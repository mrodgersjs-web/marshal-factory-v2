// Self-hosted sandbox backend: the same SandboxApi the Render SDK's sandboxes client implements, backed by Docker.
//
// WHY THIS EXISTS
// `render.ts` reaches Render's Sandboxes API (`https://api.render.com/v1/owners`, then `new Render(...).sandboxes`).
// A self-hosted factory has no Render account, so this module implements the same `SandboxApi` over the local Docker
// daemon instead. Nothing here changes the Render path: `renderSandboxApi` is untouched and is still what runs unless
// FACTORY_SANDBOX_BACKEND=docker is set (see `backend.ts`).
//
// WHAT RENDER'S SEMANTICS ARE, AND HOW DOCKER MAPS ONTO THEM
// - One sandbox is one container, kept running with `sleep infinity`, so `exec` works the way Render's does: a command
//   runs in an already-running sandbox, and an aborted exec leaves its command running (the caller reaps it).
// - A snapshot is a committed image. `snapshots.create` commits the container; `snapshots.get` answers 404 once the
//   image is gone, which is what `SandboxClient.getSnapshot` and `usableReady` treat as "retired".
// - Statuses come from Docker: a running container is `running`, an exited one is `terminated` (Render's own word for a
//   sandbox that stopped), a paused one is `suspended`. A container still being created reads `creating`.
// - IDs keep Render's shapes so every branded parser upstream accepts them: `sbx-<hex>`, `sbg-<hex>`, `snp-<hex>`.
//
// WHAT IS NOT ENFORCED HERE
// Render applies a per-sandbox egress allow-list at its network edge. Docker on a VPS cannot do per-container DNS
// allow-listing without a proxy, so `networkPolicy` is recorded and echoed back (the client parses it) but a container
// starts with ordinary bridge networking. That is a real isolation difference and is why this backend is opt-in.
// See docs/self-host.md.

import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** One exec frame, exactly what `SandboxClient.execStream` parses. */
type ExecEvent = { type: "output"; stream: "stdout" | "stderr"; data: string } | { type: "exit"; exit_code: number };

type Status = "creating" | "running" | "suspending" | "suspended" | "resuming" | "errored" | "terminated";
type ApiPolicy = { type: "allow-all" } | { type: "deny-all" } | { type: "allow-list"; rules: { domain: string }[] };

/** A rendered Docker error the client can classify: `statusCode` is what `statusOf` reads. */
const httpError = (status: number, message: string) => Object.assign(new Error(message), { statusCode: status });
const notFound = (what: string) => httpError(404, `${what} not found`);

const ID_BYTES = 10;
/** Render's own id shapes; the branded parsers upstream accept only these. */
const newId = (prefix: string) => `${prefix}-${randomBytes(ID_BYTES).toString("hex")}`;

/** Every sandbox, snapshot and group this backend owns carries these labels, so they are found again after a restart. */
const LABEL = {
	managed: "factory.managed",
	id: "factory.sandbox-id",
	name: "factory.sandbox-name",
	group: "factory.sandbox-group",
	policy: "factory.network-policy",
	created: "factory.created-at",
	image: "factory.source-image",
	snapshot: "factory.snapshot-id",
	snapshotName: "factory.snapshot-name",
	snapshotGroup: "factory.snapshot-group",
} as const;

/** The one sandbox group the Docker backend serves. Render's id shape, so the branded parser accepts it. */
export const DOCKER_GROUP_ID = "sbg-docker00000000000";

/** A snapshot id is the tag of the committed image under this repository. */
const SNAPSHOT_REPO = "factory-snapshot";
const snapshotImage = (snapshotId: string) => `${SNAPSHOT_REPO}:${snapshotId}`;

export interface DockerSandboxApiOptions {
	/** The image a sandbox starts from when no snapshot is named. */
	baseImage: string;
	/** The one sandbox group this backend serves; every sandbox and snapshot belongs to it. */
	groupId: string;
	/** Hard cap on live sandboxes, reported as the group's concurrency limit. */
	concurrencyLimit?: number;
	/** Memory ceiling per sandbox, as a Docker `--memory` value. */
	memory?: string;
	/** CPU ceiling per sandbox, as a Docker `--cpus` value. */
	cpus?: string;
	/** Docker network mode. `none` isolates the sandbox from the network, `bridge` gives it ordinary egress. */
	network?: string;
	/** Overrides the `docker` binary; the tests use a stub. */
	dockerBin?: string;
}

interface RunResult {
	code: number;
	stdout: string;
	stderr: string;
}

/**
 * Runs one `docker` command to completion. Never rejects for a non-zero exit: the code is part of the result, because
 * most callers branch on it (image present or not, container still there or not).
 */
function run(bin: string, args: string[], signal?: AbortSignal): Promise<RunResult> {
	return new Promise((resolve, reject) => {
		const child = spawn(bin, args, { stdio: ["ignore", "pipe", "pipe"] });
		let stdout = "";
		let stderr = "";
		child.stdout?.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
		child.stderr?.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
		const onAbort = () => child.kill("SIGKILL");
		if (signal) {
			if (signal.aborted) child.kill("SIGKILL");
			else signal.addEventListener("abort", onAbort, { once: true });
		}
		child.on("error", (error: NodeJS.ErrnoException) => {
			signal?.removeEventListener("abort", onAbort);
			// No Docker daemon behind this path is an infrastructure failure, not a usage error.
			reject(error.code === "ENOENT" ? httpError(503, `${bin} is not installed: ${error.message}`) : error);
		});
		child.on("close", (code, sig) => {
			signal?.removeEventListener("abort", onAbort);
			resolve({ code: code ?? (sig === "SIGKILL" ? 137 : 128), stdout, stderr });
		});
	});
}

/** Docker's state word for a container, which is not Render's status vocabulary. */
type DockerState = "created" | "running" | "paused" | "restarting" | "removing" | "exited" | "dead";

const statusOfState = (state: DockerState): Status =>
	state === "running" ? "running" : state === "paused" ? "suspended" : state === "created" || state === "restarting" ? "creating" : state === "dead" ? "errored" : "terminated";

const isMissing = (stderr: string) => /no such (object|container|image)|not found|could not find/i.test(stderr);

interface ContainerInfo {
	state: DockerState;
	labels: Record<string, string>;
	createdAt: string | null;
}

export class DockerSandboxApi {
	readonly baseImage: string;
	readonly groupId: string;
	private readonly concurrencyLimit: number;
	private readonly memory: string | undefined;
	private readonly cpus: string | undefined;
	private readonly network: string;
	private readonly bin: string;

	constructor(options: DockerSandboxApiOptions) {
		this.baseImage = options.baseImage;
		this.groupId = options.groupId;
		this.concurrencyLimit = options.concurrencyLimit ?? 10;
		this.memory = options.memory;
		this.cpus = options.cpus;
		this.network = options.network ?? "bridge";
		this.bin = options.dockerBin ?? "docker";
	}

	private async docker(args: string[], signal?: AbortSignal): Promise<RunResult> {
		return run(this.bin, args, signal);
	}

	/** Fails loudly on a Docker error, so a silent daemon problem never reads as an empty list. */
	private async must(args: string[], signal?: AbortSignal): Promise<string> {
		const result = await this.docker(args, signal);
		if (result.code !== 0) throw httpError(502, `docker ${args[0]} failed (${result.code}): ${(result.stderr || result.stdout).trim().slice(-2_000)}`);
		return result.stdout;
	}

	/** One inspect per lookup: null means Docker does not have that container, which callers turn into a 404. */
	private async inspect(sandboxId: string): Promise<ContainerInfo | null> {
		const result = await this.docker(["inspect", "--format", "{{json .}}", sandboxId]);
		if (result.code !== 0) {
			if (isMissing(result.stderr)) return null;
			throw httpError(502, `docker inspect failed (${result.code}): ${(result.stderr || result.stdout).trim().slice(-2_000)}`);
		}
		let parsed: { State?: { Status?: DockerState }; Config?: { Labels?: Record<string, string> }; Created?: string };
		try {
			parsed = JSON.parse(result.stdout.trim().split("\n").at(-1) ?? "{}");
		} catch (error) {
			throw Object.assign(httpError(502, `docker inspect returned unreadable JSON for ${sandboxId}`), { cause: error });
		}
		return { state: parsed.State?.Status ?? "dead", labels: parsed.Config?.Labels ?? {}, createdAt: parsed.Created ?? null };
	}

	private async require(sandboxId: string): Promise<ContainerInfo> {
		const info = await this.inspect(sandboxId);
		if (!info) throw notFound(`sandbox ${sandboxId}`);
		return info;
	}

	private async imageExists(image: string): Promise<boolean> {
		const result = await this.docker(["image", "inspect", "--format", "{{.Id}}", image]);
		if (result.code === 0) return true;
		if (isMissing(result.stderr)) return false;
		throw httpError(502, `docker image inspect failed (${result.code}): ${(result.stderr || result.stdout).trim().slice(-2_000)}`);
	}

	private view(id: string, name: string | null, status: Status, policy: ApiPolicy, createdAt: string | null) {
		return { id, name, sandboxGroupId: this.groupId, status, networkPolicy: policy, createdAt };
	}

	private parsePolicy(raw: string | undefined): ApiPolicy {
		if (!raw) return { type: "allow-all" };
		try {
			const parsed = JSON.parse(raw) as ApiPolicy;
			return parsed && typeof parsed.type === "string" ? parsed : { type: "allow-all" };
		} catch {
			return { type: "allow-all" };
		}
	}

	async create(input: {
		name?: string;
		sandboxGroupId?: string;
		snapshotId?: string;
		networkPolicy?: ApiPolicy;
		env?: Record<string, string>;
		idleTimeoutSeconds?: number;
		timeoutSeconds?: number;
	}): Promise<unknown> {
		const id = newId("sbx");
		const policy: ApiPolicy = input.networkPolicy ?? { type: "allow-all" };
		const image = input.snapshotId ? snapshotImage(input.snapshotId) : this.baseImage;
		const args = [
			"run",
			"--detach",
			"--name",
			id,
			"--label",
			`${LABEL.managed}=docker`,
			"--label",
			`${LABEL.id}=${id}`,
			"--label",
			`${LABEL.group}=${this.groupId}`,
			"--label",
			`${LABEL.policy}=${JSON.stringify(policy)}`,
			"--label",
			`${LABEL.created}=${new Date().toISOString()}`,
			"--label",
			`${LABEL.image}=${image}`,
		];
		if (input.name) args.push("--label", `${LABEL.name}=${input.name}`);
		for (const [key, value] of Object.entries(input.env ?? {})) args.push("--env", `${key}=${value}`);
		args.push("--network", this.network);
		if (this.memory) args.push("--memory", this.memory);
		if (this.cpus) args.push("--cpus", this.cpus);
		// The base script installs as root and creates the unprivileged runner user itself, so the container starts as root.
		// `--init` reaps the orphans of an exec that was aborted on purpose and left running.
		args.push("--init", image, "sleep", "infinity");
		const result = await this.docker(args);
		if (result.code !== 0) {
			const message = (result.stderr || result.stdout).trim();
			// A snapshot the caller believed was ready but Docker no longer has is a 404: the client then retires the row.
			if (input.snapshotId && isMissing(message)) throw notFound(`snapshot ${input.snapshotId}`);
			throw httpError(502, `docker run failed (${result.code}): ${message.slice(-2_000)}`);
		}
		return this.view(id, input.name ?? null, "creating", policy, new Date().toISOString());
	}

	async get(sandboxId: string): Promise<unknown> {
		const info = await this.require(sandboxId);
		return this.view(sandboxId, info.labels[LABEL.name] ?? null, statusOfState(info.state), this.parsePolicy(info.labels[LABEL.policy]), info.createdAt);
	}

	async list(input: { status?: Status[]; name?: string; limit?: number; cursor?: string } = {}): Promise<unknown> {
		const out = await this.must(["ps", "--all", "--filter", `label=${LABEL.managed}=docker`, "--format", "{{.Names}}"]);
		const ids = out.split("\n").map((line) => line.trim()).filter(Boolean);
		const sandboxes: { sandbox: unknown; cursor: string }[] = [];
		for (const containerName of ids) {
			// A container removed between the listing and the inspect is gone, not an error.
			const info = await this.inspect(containerName);
			if (!info) continue;
			// The id is the label set at create, not the container name: a container started from a snapshot image
			// inherits the managed label from the image, so it matches the filter even when it was started without
			// `--name sbx-…` and Docker gave it an auto name like `brave_turing`. Using the name as the id made
			// SandboxList.parse fail the whole sweep on that one entry. Skip anything with no sbx- id.
			const id = info.labels[LABEL.id] ?? containerName;
			if (!/^sbx-[a-z0-9]+$/.test(id)) continue;
			const status = statusOfState(info.state);
			if (input.status && !input.status.includes(status)) continue;
			const name = info.labels[LABEL.name] ?? null;
			if (input.name !== undefined && name !== input.name) continue;
			sandboxes.push({ sandbox: this.view(id, name, status, this.parsePolicy(info.labels[LABEL.policy]), info.createdAt), cursor: id });
		}
		// The cursor is the last id of the page, which is what `SandboxClient.listAll` follows.
		const start = input.cursor ? Math.max(sandboxes.findIndex((entry) => entry.cursor === input.cursor) + 1, 0) : 0;
		return sandboxes.slice(start, start + (input.limit ?? sandboxes.length));
	}

	async exec(sandboxId: string, command: string, _ownerId?: undefined, signal?: AbortSignal): Promise<AsyncIterable<ExecEvent>> {
		await this.require(sandboxId);
		// `bash -c` matches what the local sandbox does; the command itself is the caller's, already shell-quoted by it.
		const child = spawn(this.bin, ["exec", sandboxId, "bash", "-c", command], { stdio: ["ignore", "pipe", "pipe"] });
		const queue: ExecEvent[] = [];
		let wake: (() => void) | null = null;
		let failure: unknown;
		const push = (event: ExecEvent) => {
			queue.push(event);
			wake?.();
		};
		child.stdout?.setEncoding("utf8").on("data", (data: string) => push({ type: "output", stream: "stdout", data }));
		child.stderr?.setEncoding("utf8").on("data", (data: string) => push({ type: "output", stream: "stderr", data }));
		child.on("error", (error) => {
			failure = httpError(503, `docker exec could not start: ${error.message}`);
			wake?.();
		});
		// Like Render, an aborted exec leaves its command running inside the sandbox; only the local docker client dies.
		const onAbort = () => child.kill("SIGKILL");
		if (signal) {
			if (signal.aborted) onAbort();
			else signal.addEventListener("abort", onAbort, { once: true });
		}
		child.on("close", (code, sig) => {
			signal?.removeEventListener("abort", onAbort);
			push({ type: "exit", exit_code: code ?? (sig === "SIGKILL" ? 137 : 128) });
		});
		return {
			async *[Symbol.asyncIterator]() {
				for (;;) {
					const event = queue.shift();
					if (event) {
						yield event;
						if (event.type === "exit") return;
						continue;
					}
					if (failure) throw failure;
					await new Promise<void>((resolve) => (wake = resolve));
					wake = null;
				}
			},
		};
	}

	/**
	 * Writes through the container's own shell rather than `docker cp`, so an absolute path is written exactly where the
	 * caller asked. `docker cp` would instead copy INTO a path that already exists as a directory. The parent directory
	 * has to exist, which is what every caller arranges before it writes.
	 */
	async upload(sandboxId: string, path: string, data: string | Uint8Array): Promise<void> {
		await this.require(sandboxId);
		await new Promise<void>((resolve, reject) => {
			const child = spawn(this.bin, ["exec", "--interactive", sandboxId, "bash", "-c", 'cat > "$1"', "factory-upload", path], { stdio: ["pipe", "ignore", "pipe"] });
			let stderr = "";
			child.stderr?.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
			// A container that dies mid-write closes the pipe; the close handler reports the real reason.
			child.stdin?.on("error", () => {});
			child.on("error", (error) => reject(httpError(503, `docker exec could not start: ${error.message}`)));
			child.on("close", (code) => {
				if (code === 0) resolve();
				else reject(httpError(502, `writing ${path} failed (${code}): ${stderr.trim().slice(-2_000)}`));
			});
			child.stdin?.end(typeof data === "string" ? Buffer.from(data, "utf8") : Buffer.from(data));
		});
	}

	async download(sandboxId: string, path: string): Promise<unknown> {
		await this.require(sandboxId);
		const dir = mkdtempSync(join(tmpdir(), "factory-download-"));
		const file = join(dir, "payload");
		try {
			const result = await this.docker(["cp", `${sandboxId}:${path}`, file]);
			if (result.code !== 0) {
				const message = (result.stderr || result.stdout).trim();
				if (isMissing(message)) throw notFound(path);
				throw httpError(502, `docker cp failed (${result.code}): ${message.slice(-2_000)}`);
			}
			const bytes = await Bun.file(file).bytes();
			return { data: new Uint8Array(bytes), size: bytes.byteLength };
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}

	async terminate(sandboxId: string): Promise<void> {
		if (!(await this.inspect(sandboxId))) throw notFound(`sandbox ${sandboxId}`);
		const result = await this.docker(["rm", "--force", "--volumes", sandboxId]);
		// A container that exited between the check and the removal is terminated all the same.
		if (result.code !== 0 && !isMissing(result.stderr)) throw httpError(502, `docker rm failed (${result.code}): ${(result.stderr || result.stdout).trim().slice(-2_000)}`);
	}

	async listGroups(_input: { limit?: number } = {}): Promise<unknown> {
		return [{ sandboxGroup: { id: this.groupId, isDefault: true, concurrencyLimit: this.concurrencyLimit }, cursor: this.groupId }];
	}

	readonly snapshots = {
		/**
		 * Render's snapshot API is asynchronous: it answers `creating` at once and the client polls `get` until the
		 * snapshot is available (up to 20 minutes). `docker commit` of a base snapshot writes gigabytes and takes longer
		 * than the client's 60-second call budget, so this does the same: it starts the commit in the background and
		 * answers `creating`. Answering synchronously made every real base build fail with a call timeout.
		 *
		 * The commit is started with `spawn` rather than `run` on purpose: `run` buffers the child's output until it
		 * exits, which is the very wait being avoided. A failure is kept and reported by `get` as `failed`, which is how
		 * `SandboxClient.snapshot` and `usableReady` already treat a snapshot that did not come out.
		 */
		create: async (input: { sandboxId: string; kind?: string; name?: string; ttlSeconds?: number }): Promise<unknown> => {
			await this.require(input.sandboxId);
			const id = newId("snp");
			const image = snapshotImage(id);
			const args = ["commit"];
			args.push("--change", `LABEL ${LABEL.managed}=docker`, "--change", `LABEL ${LABEL.snapshot}=${id}`, "--change", `LABEL ${LABEL.snapshotGroup}=${this.groupId}`);
			if (input.name) args.push("--change", `LABEL ${LABEL.snapshotName}=${input.name}`);
			args.push(input.sandboxId, image);
			const commit = spawn(this.bin, args, { stdio: ["ignore", "ignore", "pipe"] });
			let stderr = "";
			commit.stderr?.setEncoding("utf8").on("data", (chunk: string) => (stderr = (stderr + chunk).slice(-2_000)));
			this.commits.set(id, { image, state: "creating" });
			const fail = (why: string) => {
				const record = this.commits.get(id);
				if (record) record.state = "failed";
				this.failures.set(id, why);
			};
			commit.on("error", (error) => fail(`docker commit could not start: ${error.message}`));
			commit.on("close", (code) => {
				if (code === 0) {
					const record = this.commits.get(id);
					if (record) record.state = "available";
				} else fail(`docker commit failed (${code}): ${stderr.trim().slice(-2_000)}`);
			});
			return { id, sandboxGroupId: this.groupId, status: "creating", sizeBytes: null };
		},

		/**
		 * Never blocks. Render's `get` answers `creating` while a snapshot is being written, and the client polls it
		 * once a second for up to 20 minutes. Awaiting the commit here would put the whole write inside one call, which
		 * is the 60-second budget that made every real base build fail. So this reports the commit's own state: still
		 * running, finished with an image, or finished without one.
		 */
		get: async (input: { sandboxGroupId?: string; snapshotId: string }): Promise<unknown> => {
			const record = this.commits.get(input.snapshotId);
			if (record) {
				// While this process's own commit is still running, the answer is known without asking Docker. That is what
				// keeps a poll cheap and non-blocking, which is the whole point of the asynchronous shape.
				if (record.state === "creating") return { id: input.snapshotId, sandboxGroupId: this.groupId, status: "creating", sizeBytes: null };
				if (record.state === "failed") return { id: input.snapshotId, sandboxGroupId: this.groupId, status: "failed", sizeBytes: null };
			}
			// A snapshot this process did not start is known only by its image; its presence is the proof it finished.
			const image = snapshotImage(input.snapshotId);
			if (!(await this.imageExists(image))) throw notFound(`snapshot ${input.snapshotId}`);
			if (record) this.commits.delete(input.snapshotId);
			return { id: input.snapshotId, sandboxGroupId: this.groupId, status: "available", sizeBytes: await this.imageSize(image) };
		},

		delete: async (input: { sandboxGroupId?: string; snapshotId: string }): Promise<void> => {
			const image = snapshotImage(input.snapshotId);
			const result = await this.docker(["image", "rm", image]);
			// Render answers 204 for a snapshot already gone; the client treats 404 the same way.
			if (result.code !== 0 && !isMissing(result.stderr)) throw httpError(502, `docker image rm failed (${result.code}): ${(result.stderr || result.stdout).trim().slice(-2_000)}`);
		},
	};

	/** Commits this process started, and how each ended. A `failed` one keeps its reason so `get` can explain it. */
	private readonly commits = new Map<string, { image: string; state: "creating" | "available" | "failed" }>();
	private readonly failures = new Map<string, string>();

	private async imageSize(image: string): Promise<number | null> {
		const result = await this.docker(["image", "inspect", "--format", "{{.Size}}", image]);
		if (result.code !== 0) return null;
		const size = Number(result.stdout.trim());
		return Number.isFinite(size) ? size : null;
	}
}
