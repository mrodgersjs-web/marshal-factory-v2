// The one place each service asks for its sandbox client and its task starter, so a self-hosted factory switches both
// with two environment variables and the Render path keeps its upstream behaviour.
//
// WHY THIS EXISTS
// Every service built these itself: `new SandboxClient(renderSandboxApi(apiKey, await resolveWorkspaceId(...)))` and
// `renderTasks(apiKey, await workflowSlug(apiKey, env))`, which both need a Render account. The self-hosted deploy has
// none, so this module answers the same two questions for either backend:
//
// - Sandboxes: Render's API, or the local Docker daemon (`FACTORY_SANDBOX_BACKEND=docker`, see `docker-api.ts`).
// - Task starts: Render Workflows, or the Render CLI's local task server (`RENDER_USE_LOCAL_DEV=true`, which is upstream's
//   own local path; see `packages/core/src/dispatch.ts`).
//
// NOTHING CHANGES FOR RENDER. With neither variable set, `RENDER_API_KEY` is required exactly as before and every call
// goes to Render. An operator who forgets to configure a backend gets the old error, never a silent container.

import { localWorkflowsRequested, type SandboxGroupId, SandboxGroupId as GroupId, type TaskStarter } from "@factory/core";
import type { SandboxApi } from "./api";
import { SandboxClient } from "./client";
import { DOCKER_GROUP_ID, DockerSandboxApi } from "./docker-api";

export { DOCKER_GROUP_ID };
import { renderSandboxApi, resolveSandboxGroupId, resolveWorkspaceId } from "./render";
import { renderTasks, webServiceUrl, workflowSlug } from "./workflows";

export const SANDBOX_BACKEND_ENV = "FACTORY_SANDBOX_BACKEND";
export const DOCKER_BASE_IMAGE_ENV = "FACTORY_DOCKER_BASE_IMAGE";
export const DOCKER_MEMORY_ENV = "FACTORY_DOCKER_MEMORY";
export const DOCKER_CPUS_ENV = "FACTORY_DOCKER_CPUS";
export const DOCKER_NETWORK_ENV = "FACTORY_DOCKER_NETWORK";
export const DOCKER_CONCURRENCY_ENV = "FACTORY_DOCKER_CONCURRENCY";

type Env = Record<string, string | undefined>;

export type SandboxBackend = "render" | "docker";

export const sandboxBackend = (env: Env): SandboxBackend => (env[SANDBOX_BACKEND_ENV] === "docker" ? "docker" : "render");

/**
 * A positive whole number, or the fallback. A group concurrency limit has to be a number the client can parse, so a
 * mistyped value falls back instead of failing every sandbox read.
 */
const positiveInt = (value: string | undefined, fallback: number): number => {
	if (value === undefined || value === "") return fallback;
	const parsed = Number(value);
	return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
};

/**
 * The sandbox backend's API and the group its sandboxes belong to. Render resolves the group from the workspace; the
 * Docker backend serves exactly one and reports it as the default, so the group is known without a lookup.
 */
export interface SandboxBackendWiring {
	backend: SandboxBackend;
	api: SandboxApi;
	client: SandboxClient;
	groupId: () => Promise<SandboxGroupId>;
	/** Render's `RENDER_SANDBOX_GROUP_ID`, which reconcile reads to tell "the default group" from a pinned one. */
	configuredGroupId: string | undefined;
}

export async function sandboxWiring(env: Env): Promise<SandboxBackendWiring> {
	if (sandboxBackend(env) !== "docker") {
		const apiKey = env.RENDER_API_KEY;
		if (!apiKey) throw new Error("RENDER_API_KEY is not set; set it for the Render backend or FACTORY_SANDBOX_BACKEND=docker for the self-hosted one");
		const api = renderSandboxApi(apiKey, await resolveWorkspaceId(apiKey, env.RENDER_WORKSPACE_ID));
		const client = new SandboxClient(api);
		return { backend: "render", api, client, groupId: () => resolveSandboxGroupId(client, env.RENDER_SANDBOX_GROUP_ID), configuredGroupId: env.RENDER_SANDBOX_GROUP_ID };
	}
	const api = new DockerSandboxApi({
		baseImage: env[DOCKER_BASE_IMAGE_ENV] || "factory-base:latest",
		groupId: DOCKER_GROUP_ID,
		concurrencyLimit: positiveInt(env[DOCKER_CONCURRENCY_ENV], 10),
		...(env[DOCKER_MEMORY_ENV] ? { memory: env[DOCKER_MEMORY_ENV] } : {}),
		...(env[DOCKER_CPUS_ENV] ? { cpus: env[DOCKER_CPUS_ENV] } : {}),
		...(env[DOCKER_NETWORK_ENV] ? { network: env[DOCKER_NETWORK_ENV] } : {}),
	});
	const client = new SandboxClient(api);
	const groupId = GroupId.parse(DOCKER_GROUP_ID);
	return { backend: "docker", api, client, groupId: async () => groupId, configuredGroupId: undefined };
}

/**
 * The task starter. A self-hosted deploy runs the Render CLI's local task server, which the SDK reaches when
 * `localDev` is set; the workflow name is then the slug the server was started with, so no Render lookup happens.
 * On Render this is upstream's own call.
 */
export async function taskStarter(env: Env): Promise<TaskStarter> {
	const apiKey = env.RENDER_API_KEY;
	if (sandboxBackend(env) === "docker" || localWorkflowsRequested(env)) {
		// The local server takes the token as the client credential and does not check it, but the SDK refuses an
		// empty one, so a self-hosted deploy sets a placeholder rather than a real Render key.
		return renderTasks(apiKey || "local-dev", env.FACTORY_WORKFLOW_SLUG || "local", { localDev: true });
	}
	if (!apiKey) throw new Error("RENDER_API_KEY is not set");
	return renderTasks(apiKey, await workflowSlug(apiKey, env));
}

/**
 * The dashboard's public URL. `FACTORY_PUBLIC_URL` wins for both backends (upstream already does this); a self-hosted
 * deploy must set it, because there is no Render web service to ask.
 */
export async function publicUrl(env: Env): Promise<string> {
	const configured = env.FACTORY_PUBLIC_URL;
	if (configured) return configured;
	if (sandboxBackend(env) === "docker") throw new Error("FACTORY_PUBLIC_URL is not set; a self-hosted factory has no Render web service to ask for its URL");
	const apiKey = env.RENDER_API_KEY;
	if (!apiKey) throw new Error("RENDER_API_KEY is not set");
	return webServiceUrl(apiKey, env);
}

/** True when this process should treat `RENDER_API_KEY` as required. Kept so every `required(...)` list stays honest. */
export const renderKeyRequired = (env: Env): boolean => sandboxBackend(env) !== "docker";
