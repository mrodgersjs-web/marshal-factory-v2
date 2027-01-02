import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DOCKER_GROUP_ID } from "./backend";
import { DockerSandboxApi } from "./docker-api";

type Rule = { match: (args: string[]) => boolean; out?: string; err?: string; code?: number; slow?: boolean };

/** A `docker` stub: each rule's matcher is serialized and re-evaluated in the stub process, and every call is logged. */
function stub(rules: Rule[]) {
	const dir = mkdtempSync(join(tmpdir(), "docker-stub-"));
	const bin = join(dir, "docker");
	const log = join(dir, "calls.log");
	const script = `#!/usr/bin/env bun
const args = process.argv.slice(2);
await Bun.write(${JSON.stringify(log)}, (await Bun.file(${JSON.stringify(log)}).text().catch(() => "")) + JSON.stringify(args) + "\\n");
const rules = ${JSON.stringify(rules.map((r) => ({ m: r.match.toString(), out: r.out ?? "", err: r.err ?? "", code: r.code ?? 0, slow: r.slow ?? false })))};
const hit = rules.find((r) => (0, eval)(r.m)(args));
if (!hit) { process.stderr.write("no stub rule for " + args.join(" ") + "\\n"); process.exit(97); }
if (hit.slow) await Bun.sleep(3000);
if (hit.out) process.stdout.write(hit.out);
if (hit.err) process.stderr.write(hit.err);
process.exit(hit.code);
`;
	writeFileSync(bin, script, { mode: 0o755 });
	const calls = async () => (await Bun.file(log).text().catch(() => "")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line) as string[]);
	return { bin, calls };
}

/** Polls until the answer stops being `creating`, the way `SandboxClient.snapshot` does. */
async function until(read: () => Promise<unknown>): Promise<{ status: string }> {
	for (let attempt = 0; attempt < 100; attempt++) {
		const value = (await read()) as { status: string };
		if (value.status !== "creating") return value;
		await Bun.sleep(50);
	}
	throw new Error("still creating after 100 polls");
}

const container = (state: string, labels: Record<string, string> = {}) => JSON.stringify({ State: { Status: state }, Config: { Labels: labels }, Created: "2026-12-21T00:00:00Z" });
const api = (bin: string) => new DockerSandboxApi({ baseImage: "factory-base:latest", groupId: DOCKER_GROUP_ID, dockerBin: bin });

describe("DockerSandboxApi", () => {
	const policy = { type: "allow-list" as const, rules: [{ domain: "github.com" }] };

	test("create starts a detached container from the base image and keeps Render id shapes", async () => {
		const { bin, calls } = stub([{ match: (a) => a[0] === "run", out: "container-id\n" }]);
		const made = (await api(bin).create({ name: "job-1", networkPolicy: policy })) as { id: string; status: string; networkPolicy: unknown; sandboxGroupId: string };
		expect(made.id).toMatch(/^sbx-[a-z0-9]+$/);
		expect(made.status).toBe("creating");
		expect(made.sandboxGroupId).toBe(DOCKER_GROUP_ID);
		expect(made.networkPolicy).toEqual(policy);
		const args = (await calls())[0] ?? [];
		expect(args).toContain("--detach");
		expect(args.at(-1)).toBe("infinity");
		expect(args[args.indexOf("factory-base:latest")]).toBe("factory-base:latest");
	});

	test("create from a snapshot starts that snapshot's image, not the base", async () => {
		const { bin, calls } = stub([{ match: (a) => a[0] === "run", out: "ok\n" }]);
		await api(bin).create({ snapshotId: "snp-abc123" });
		const args = (await calls())[0] ?? [];
		expect(args).toContain("factory-snapshot:snp-abc123");
		expect(args).not.toContain("factory-base:latest");
	});

	test("create from a missing snapshot is a 404, so the caller retires the row", async () => {
		const { bin } = stub([{ match: (a) => a[0] === "run", err: "Error: no such image: factory-snapshot:snp-x\n", code: 125 }]);
		await expect(api(bin).create({ snapshotId: "snp-x" })).rejects.toMatchObject({ statusCode: 404 });
	});

	test("a docker failure that is not a missing snapshot stays a 502, never a 404", async () => {
		const { bin } = stub([{ match: (a) => a[0] === "run", err: "Error response from daemon: no space left on device\n", code: 125 }]);
		await expect(api(bin).create({ snapshotId: "snp-x" })).rejects.toMatchObject({ statusCode: 502 });
	});

	test("get maps docker states onto the statuses the client polls for, in one inspect", async () => {
		const cases: [string, string][] = [
			["running", "running"],
			["paused", "suspended"],
			["created", "creating"],
			["restarting", "creating"],
			["exited", "terminated"],
			["dead", "errored"],
		];
		for (const [dockerState, expected] of cases) {
			const { bin, calls } = stub([{ match: (a) => a[0] === "inspect", out: container(dockerState, { "factory.sandbox-name": "job-1" }) }]);
			const info = (await api(bin).get("sbx-abc")) as { status: string; name: string; createdAt: string };
			expect(info.status).toBe(expected);
			expect(info.name).toBe("job-1");
			expect(info.createdAt).toBe("2026-12-21T00:00:00Z");
			expect(await calls()).toHaveLength(1);
		}
	});

	test("get on a removed container is a 404", async () => {
		const { bin } = stub([{ match: (a) => a[0] === "inspect", err: "Error: No such object: sbx-gone\n", code: 1 }]);
		await expect(api(bin).get("sbx-gone")).rejects.toMatchObject({ statusCode: 404 });
	});

	test("a docker daemon failure is a 502, never mistaken for a missing container", async () => {
		const { bin } = stub([{ match: (a) => a[0] === "inspect", err: "Cannot connect to the Docker daemon\n", code: 1 }]);
		await expect(api(bin).get("sbx-abc")).rejects.toMatchObject({ statusCode: 502 });
	});

	test("list filters by status and name and carries the cursor the client follows", async () => {
		const { bin } = stub([
			{ match: (a) => a[0] === "ps", out: "sbx-a\nsbx-b\n" },
			{ match: (a) => a[0] === "inspect" && a.at(-1) === "sbx-a", out: container("running", { "factory.sandbox-name": "keep" }) },
			{ match: (a) => a[0] === "inspect" && a.at(-1) === "sbx-b", out: container("exited", { "factory.sandbox-name": "drop" }) },
		]);
		const page = (await api(bin).list({ status: ["running"] })) as { sandbox: { id: string; name: string }; cursor: string }[];
		expect(page.map((entry) => entry.sandbox.id)).toEqual(["sbx-a"]);
		expect(page[0]?.sandbox.name).toBe("keep");
		expect(page[0]?.cursor).toBe("sbx-a");
	});

	test("list by name finds the builder sandbox a build row is named after", async () => {
		const { bin } = stub([
			{ match: (a) => a[0] === "ps", out: "sbx-a\nsbx-b\n" },
			{ match: (a) => a[0] === "inspect" && a.at(-1) === "sbx-a", out: container("running", { "factory.sandbox-name": "base_1" }) },
			{ match: (a) => a[0] === "inspect" && a.at(-1) === "sbx-b", out: container("running", { "factory.sandbox-name": "base_2" }) },
		]);
		const page = (await api(bin).list({ name: "base_2" })) as { sandbox: { id: string } }[];
		expect(page.map((entry) => entry.sandbox.id)).toEqual(["sbx-b"]);
	});

	test("list uses the sandbox-id label, not the container name, and skips containers with no sbx- id", async () => {
		const { bin } = stub([
			{ match: (a) => a[0] === "ps", out: "brave_turing\nsbx-a\nrenamed\n" },
			{ match: (a) => a[0] === "inspect" && a.at(-1) === "brave_turing", out: container("running", { "factory.sandbox-name": "stray" }) },
			{ match: (a) => a[0] === "inspect" && a.at(-1) === "sbx-a", out: container("running", { "factory.sandbox-id": "sbx-a", "factory.sandbox-name": "keep" }) },
			{ match: (a) => a[0] === "inspect" && a.at(-1) === "renamed", out: container("running", { "factory.sandbox-id": "sbx-renamed1", "factory.sandbox-name": "keep" }) },
		]);
		const page = (await api(bin).list()) as { sandbox: { id: string; name: string | null }; cursor: string }[];
		expect(page.map((entry) => entry.sandbox.id)).toEqual(["sbx-a", "sbx-renamed1"]);
		expect(page.map((entry) => entry.cursor)).toEqual(["sbx-a", "sbx-renamed1"]);
	});

	test("list skips a container that was removed between the listing and the inspect", async () => {
		const { bin } = stub([
			{ match: (a) => a[0] === "ps", out: "sbx-a\nsbx-gone\n" },
			{ match: (a) => a[0] === "inspect" && a.at(-1) === "sbx-a", out: container("running") },
			{ match: (a) => a[0] === "inspect" && a.at(-1) === "sbx-gone", err: "Error: No such object\n", code: 1 },
		]);
		const page = (await api(bin).list()) as { sandbox: { id: string } }[];
		expect(page.map((entry) => entry.sandbox.id)).toEqual(["sbx-a"]);
	});

	test("terminate is idempotent for a container that exited between the check and the removal", async () => {
		const { bin } = stub([
			{ match: (a) => a[0] === "inspect", out: container("running") },
			{ match: (a) => a[0] === "rm", err: "Error: No such container: sbx-a\n", code: 1 },
		]);
		await expect(api(bin).terminate("sbx-a")).resolves.toBeUndefined();
	});

	test("terminate on a container that never existed is a 404, which the client swallows", async () => {
		const { bin } = stub([{ match: (a) => a[0] === "inspect", err: "Error: No such object\n", code: 1 }]);
		await expect(api(bin).terminate("sbx-gone")).rejects.toMatchObject({ statusCode: 404 });
	});

	test("snapshots.get on a missing image is a 404, so usableReady retires the row", async () => {
		const { bin } = stub([{ match: (a) => a[0] === "image", err: "Error: No such image\n", code: 1 }]);
		await expect(api(bin).snapshots.get({ snapshotId: "snp-gone" })).rejects.toMatchObject({ statusCode: 404 });
	});

	test("snapshots.get on a present image answers available with its size", async () => {
		const { bin } = stub([
			{ match: (a) => a[0] === "image" && a[1] === "inspect" && a[3] === "{{.Id}}", out: "sha256:abc\n" },
			{ match: (a) => a[0] === "image" && a[1] === "inspect" && a[3] === "{{.Size}}", out: "123456\n" },
		]);
		const found = (await api(bin).snapshots.get({ snapshotId: "snp-abc" })) as { id: string; sandboxGroupId: string; status: string; sizeBytes: number };
		expect(found).toEqual({ id: "snp-abc", sandboxGroupId: DOCKER_GROUP_ID, status: "available", sizeBytes: 123456 });
	});

	test("snapshots.create answers creating at once, then get reports available with the size", async () => {
		const { bin, calls } = stub([
			{ match: (a) => a[0] === "inspect", out: container("running") },
			{ match: (a) => a[0] === "commit", out: "sha256:deadbeef\n" },
			{ match: (a) => a[0] === "image" && a[3] === "{{.Id}}", out: "sha256:deadbeef\n" },
			{ match: (a) => a[0] === "image" && a[3] === "{{.Size}}", out: "123456\n" },
		]);
		const sandboxApi = api(bin);
		const made = (await sandboxApi.snapshots.create({ sandboxId: "sbx-a", name: "factory-base-abc", ttlSeconds: 0 })) as { id: string; status: string; sizeBytes: number | null };
		expect(made.id).toMatch(/^snp-[a-z0-9]+$/);
		// Render answers creating immediately; the client then polls. A synchronous answer would exceed its 60s call budget.
		expect(made.status).toBe("creating");
		expect(made.sizeBytes).toBeNull();
		// The commit runs in the background, so poll the way `SandboxClient.snapshot` does.
		const found = (await until(() => sandboxApi.snapshots.get({ snapshotId: made.id }))) as { status: string; sizeBytes: number };
		expect(found.status).toBe("available");
		expect(found.sizeBytes).toBe(123456);
		const commit = (await calls()).find((args) => args[0] === "commit");
		expect(commit).toContain(`factory-snapshot:${made.id}`);
		expect(commit).toContain("sbx-a");
	});

	test("get answers creating while the commit is still writing, and never waits for it", async () => {
		// A commit that outlives the poll: `get` has to answer from state, not block, or it would spend the caller's
		// whole 60-second budget inside one call.
		const { bin } = stub([
			{ match: (a) => a[0] === "inspect", out: container("running") },
			{ match: (a) => a[0] === "commit", out: "sha256:deadbeef\n", code: 0, slow: true },
			{ match: (a) => a[0] === "image" && a[3] === "{{.Id}}", err: "Error: No such image\n", code: 1 },
		]);
		const sandboxApi = api(bin);
		const made = (await sandboxApi.snapshots.create({ sandboxId: "sbx-a", name: "slow", ttlSeconds: 0 })) as { id: string };
		const started = performance.now();
		const found = (await sandboxApi.snapshots.get({ snapshotId: made.id })) as { status: string };
		expect(found.status).toBe("creating");
		expect(performance.now() - started).toBeLessThan(1_000);
	});

	test("a commit that fails is reported as failed, not as a missing snapshot", async () => {
		const { bin } = stub([
			{ match: (a) => a[0] === "inspect", out: container("running") },
			{ match: (a) => a[0] === "commit", err: "Error response from daemon: no space left on device\n", code: 1 },
		]);
		const sandboxApi = api(bin);
		const made = (await sandboxApi.snapshots.create({ sandboxId: "sbx-a", name: "x", ttlSeconds: 0 })) as { id: string };
		const found = (await until(() => sandboxApi.snapshots.get({ snapshotId: made.id }))) as { status: string };
		expect(found.status).toBe("failed");
	});

	test("every poll for a finished commit sees the same answer", async () => {
		const { bin } = stub([
			{ match: (a) => a[0] === "inspect", out: container("running") },
			{ match: (a) => a[0] === "commit", out: "sha256:deadbeef\n" },
			{ match: (a) => a[0] === "image" && a[3] === "{{.Id}}", out: "sha256:deadbeef\n" },
			{ match: (a) => a[0] === "image" && a[3] === "{{.Size}}", out: "999\n" },
		]);
		const sandboxApi = api(bin);
		const made = (await sandboxApi.snapshots.create({ sandboxId: "sbx-a", name: "x", ttlSeconds: 0 })) as { id: string };
		const first = (await until(() => sandboxApi.snapshots.get({ snapshotId: made.id }))) as { status: string };
		const second = (await sandboxApi.snapshots.get({ snapshotId: made.id })) as { status: string };
		expect(first.status).toBe("available");
		expect(second.status).toBe("available");
	});

	test("snapshots.create on a missing sandbox is a 404", async () => {
		const { bin } = stub([{ match: (a) => a[0] === "inspect", err: "Error: No such object\n", code: 1 }]);
		await expect(api(bin).snapshots.create({ sandboxId: "sbx-gone", name: "x", ttlSeconds: 0 })).rejects.toMatchObject({ statusCode: 404 });
	});

	test("snapshots.delete on a missing image resolves, like Render's 204", async () => {
		const { bin } = stub([{ match: (a) => a[0] === "image" && a[1] === "rm", err: "Error: No such image\n", code: 1 }]);
		await expect(api(bin).snapshots.delete({ snapshotId: "snp-gone" })).resolves.toBeUndefined();
	});

	test("exec streams output frames then exactly one exit frame", async () => {
		const { bin } = stub([{ match: (a) => a[0] === "inspect", out: container("running") }, { match: (a) => a[0] === "exec", out: "hello\n", code: 3 }]);
		const frames: unknown[] = [];
		for await (const frame of await api(bin).exec("sbx-a", "echo hello")) frames.push(frame);
		expect(frames).toContainEqual({ type: "output", stream: "stdout", data: "hello\n" });
		expect(frames.at(-1)).toEqual({ type: "exit", exit_code: 3 });
		expect(frames.filter((frame) => (frame as { type: string }).type === "exit")).toHaveLength(1);
	});

	test("exec on a missing sandbox is a 404 before anything is spawned", async () => {
		const { bin, calls } = stub([{ match: (a) => a[0] === "inspect", err: "Error: No such object\n", code: 1 }]);
		await expect(api(bin).exec("sbx-gone", "true")).rejects.toMatchObject({ statusCode: 404 });
		expect((await calls()).some((args) => args[0] === "exec")).toBe(false);
	});

	test("upload writes through the container shell, so an absolute path lands where asked", async () => {
		const { bin, calls } = stub([{ match: (a) => a[0] === "inspect", out: container("running") }, { match: (a) => a[0] === "exec", out: "" }]);
		await api(bin).upload("sbx-a", "/opt/factory/base.sh", "#!/bin/bash\n");
		const exec = (await calls()).find((args) => args[0] === "exec");
		expect(exec).toContain("--interactive");
		expect(exec?.at(-1)).toBe("/opt/factory/base.sh");
	});

	test("download of a missing path is a 404", async () => {
		const { bin } = stub([
			{ match: (a) => a[0] === "inspect", out: container("running") },
			{ match: (a) => a[0] === "cp", err: "Error: No such container:path: sbx-a:/nope\n", code: 1 },
		]);
		await expect(api(bin).download("sbx-a", "/nope")).rejects.toMatchObject({ statusCode: 404 });
	});

	test("a missing docker binary is a 503, not an empty result", async () => {
		const bare = new DockerSandboxApi({ baseImage: "factory-base:latest", groupId: DOCKER_GROUP_ID, dockerBin: "/nonexistent/docker" });
		await expect(bare.get("sbx-a")).rejects.toMatchObject({ statusCode: 503 });
	});
});
