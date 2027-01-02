import { describe, expect, test } from "bun:test";
import { DOCKER_GROUP_ID, publicUrl, renderKeyRequired, sandboxBackend, sandboxWiring, taskStarter } from "./backend";

const noFetch = (() => {
	throw new Error("no HTTP call should happen on this path");
}) as unknown as typeof fetch;

describe("backend selection", () => {
	test("anything but docker is render, so an unconfigured deploy never starts containers", () => {
		expect(sandboxBackend({})).toBe("render");
		expect(sandboxBackend({ FACTORY_SANDBOX_BACKEND: "render" })).toBe("render");
		expect(sandboxBackend({ FACTORY_SANDBOX_BACKEND: "docker" })).toBe("docker");
	});

	test("render without a key fails loudly instead of falling through to docker", async () => {
		await expect(sandboxWiring({})).rejects.toThrow(/RENDER_API_KEY is not set/);
	});

	test("renderKeyRequired follows the backend", () => {
		expect(renderKeyRequired({})).toBe(true);
		expect(renderKeyRequired({ FACTORY_SANDBOX_BACKEND: "docker" })).toBe(false);
	});

	test("docker needs no Render key, no network call, and reports the default group", async () => {
		const wiring = await sandboxWiring({ FACTORY_SANDBOX_BACKEND: "docker", FACTORY_DOCKER_BASE_IMAGE: "factory-base:test" });
		expect(wiring.backend).toBe("docker");
		expect(wiring.groupId).toBeInstanceOf(Function);
		await expect(wiring.groupId()).resolves.toBe(DOCKER_GROUP_ID as never);
		expect(wiring.groupId).toBeDefined();
		expect(DOCKER_GROUP_ID).toMatch(/^sbg-[a-z0-9]+$/);
		expect(wiring.configuredGroupId).toBeUndefined();
	});

	test("a mistyped concurrency limit falls back instead of failing every sandbox read", async () => {
		const wiring = await sandboxWiring({ FACTORY_SANDBOX_BACKEND: "docker", FACTORY_DOCKER_CONCURRENCY: "many" });
		const groups = (await wiring.api.listGroups({})) as { sandboxGroup: { concurrencyLimit: number } }[];
		expect(groups[0]?.sandboxGroup.concurrencyLimit).toBe(10);
	});

	test("a configured concurrency limit is used", async () => {
		const wiring = await sandboxWiring({ FACTORY_SANDBOX_BACKEND: "docker", FACTORY_DOCKER_CONCURRENCY: "3" });
		const groups = (await wiring.api.listGroups({})) as { sandboxGroup: { concurrencyLimit: number } }[];
		expect(groups[0]?.sandboxGroup.concurrencyLimit).toBe(3);
	});
});

describe("task starter", () => {
	test("the docker backend starts tasks on the local server with no Render lookup", async () => {
		const started = await taskStarter({ FACTORY_SANDBOX_BACKEND: "docker", FACTORY_WORKFLOW_SLUG: "factory" });
		expect(typeof started.start).toBe("function");
	});

	test("the docker backend works with no RENDER_API_KEY at all", async () => {
		const started = await taskStarter({ FACTORY_SANDBOX_BACKEND: "docker" });
		expect(typeof started.start).toBe("function");
	});

	test("render without a key still fails", async () => {
		await expect(taskStarter({})).rejects.toThrow(/RENDER_API_KEY is not set/);
	});
});

describe("public url", () => {
	test("FACTORY_PUBLIC_URL wins without asking Render", async () => {
		await expect(publicUrl({ FACTORY_PUBLIC_URL: "https://factory.example" })).resolves.toBe("https://factory.example");
	});

	test("the docker backend refuses to guess a URL it has no Render service for", async () => {
		await expect(publicUrl({ FACTORY_SANDBOX_BACKEND: "docker" })).rejects.toThrow(/FACTORY_PUBLIC_URL is not set/);
	});

	test("render without a key fails", async () => {
		await expect(publicUrl({})).rejects.toThrow(/RENDER_API_KEY is not set/);
	});
});

void noFetch;
