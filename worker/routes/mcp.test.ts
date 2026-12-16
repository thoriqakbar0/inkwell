import { beforeEach, expect, it, vi } from "vitest";
import worker from "../index";
import type { Env } from "../types";

const db = vi.hoisted(() => ({
  user: vi.fn(),
  files: vi.fn(),
  file: vi.fn(),
  folder: vi.fn(),
  create: vi.fn(),
  get: vi.fn(),
}));
vi.mock("../db/repos/users", () => ({ findById: db.user }));
vi.mock("../db/repos/files", () => ({ listForOwner: db.files, findById: db.file }));
vi.mock("../db/repos/folders", () => ({ existsForOwner: db.folder }));
vi.mock("../services/file-blob", async (load) => ({
  ...(await load<typeof import("../services/file-blob")>()),
  createFile: db.create,
}));

const bucket: Pick<R2Bucket, "get"> = { get: db.get };
const env = { MCP_ACCESS: "owner:test", R2: bucket } as Env;

function post(method: string, params?: object, headers?: Record<string, string>) {
  const request = new Request("https://example.org/api/mcp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      Authorization: "Bearer test",
      ...headers,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return worker.fetch(request, env, {} as ExecutionContext);
}

beforeEach(() => {
  vi.resetAllMocks();
  db.user.mockResolvedValue({ id: "owner", disabled: false });
});

it("requires a bearer credential and rejects foreign origins before querying D1", async () => {
  expect((await post("tools/list", {}, { Authorization: "" })).status).toBe(401);
  expect((await post("tools/list", {}, { Authorization: "Bearer other" })).status).toBe(401);
  expect((await post("tools/list", {}, { Origin: "https://other.example" })).status).toBe(403);
  expect(db.user).not.toHaveBeenCalled();
});

it("checks the bound account on every request", async () => {
  db.user.mockResolvedValueOnce({ disabled: true }).mockResolvedValueOnce(null);
  expect((await post("tools/list")).status).toBe(403);
  expect((await post("tools/list")).status).toBe(403);
  expect(db.user).toHaveBeenCalledWith(env, "owner");
});

it("initializes and discovers the four tools over stateless HTTP", async () => {
  const init = await post("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "test", version: "1" },
  });
  expect(await init.json()).toMatchObject({ result: { serverInfo: { name: "inkwell" } } });
  const response = await post("tools/list");
  const body = await response.json<{ result: { tools: { name: string }[] } }>();
  expect(body.result.tools.map((tool) => tool.name).sort()).toEqual([
    "create_file",
    "list_files",
    "list_folders",
    "read_file",
  ]);
});

async function call(name: string, args: object) {
  const response = await post("tools/call", { name, arguments: args });
  expect(response.status).toBe(200);
  return response.json();
}

it("prevents reading an unowned file or creating in an unowned folder", async () => {
  db.file.mockResolvedValue(null);
  db.folder.mockResolvedValue(false);
  expect(await call("read_file", { id: "other" })).toMatchObject({ result: { isError: true } });
  expect(db.file).toHaveBeenCalledWith(env, "owner", "other");
  expect(db.get).not.toHaveBeenCalled();
  expect(
    await call("create_file", {
      name: "test",
      folderId: "other",
      content: { kind: "notes", source: "test" },
    }),
  ).toMatchObject({ result: { isError: true } });
  expect(db.folder).toHaveBeenCalledWith(env, "owner", "other");
  expect(db.create).not.toHaveBeenCalled();
});

it("creates Markdown under the configured account and reads stored JSON", async () => {
  db.create.mockResolvedValue({ id: "note" });
  const content = { kind: "notes", source: "# Test" };
  expect(await call("create_file", { name: "title", content })).toMatchObject({
    result: { isError: false },
  });
  expect(db.create).toHaveBeenCalledWith(env, "owner", null, "title", "notes", {
    seed: { ...content, format: "markdown-v1" },
  });
  db.file.mockResolvedValue({ id: "note", kind: "notes", name: "title", version: 1 });
  db.get.mockResolvedValue({ size: 42, json: async () => content });
  expect(await call("read_file", { id: "note" })).toMatchObject({
    result: { content: [{ text: expect.stringContaining("# Test") }] },
  });
});
