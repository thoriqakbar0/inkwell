import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport as HttpTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { z } from "zod";
import * as files from "../db/repos/files";
import * as folders from "../db/repos/folders";
import * as users from "../db/repos/users";
import { timingSafeEqual } from "../lib/crypto";
import { r2FileKey } from "../lib/responses";
import {
  createFile,
  normalizeImportedExcalidraw,
  validateBlobForKind,
} from "../services/file-blob";
import type { Env } from "../types";

const id = z.string().min(1).max(64);
const readOnly = { readOnlyHint: true, openWorldHint: false };
const maxBytes = 1024 * 1024;

function result(value: unknown, isError = false) {
  return { content: [{ type: "text" as const, text: JSON.stringify(value) }], isError };
}

function registerReads(server: McpServer, env: Env, owner: string) {
  server.registerTool(
    "list_folders",
    {
      description: "List active Inkwell folders and their parent IDs.",
      annotations: readOnly,
    },
    async () => {
      const rows = await folders.listForOwner(env, owner);
      return result(rows.map(({ id, name, parent_id }) => ({ id, name, parentId: parent_id })));
    },
  );

  server.registerTool(
    "list_files",
    {
      description: "Search 1000 recent files by name. Omit folderId for all, null for root.",
      annotations: readOnly,
      inputSchema: { query: z.string().max(200).optional(), folderId: id.nullable().optional() },
    },
    async ({ query, folderId }) => {
      const rows = await files.listForOwner(env, owner);
      const match = query?.toLowerCase() ?? "";
      return result(
        rows
          .filter(
            (row) =>
              (folderId === undefined || row.folder_id === folderId) &&
              row.name.toLowerCase().includes(match),
          )
          .map(({ id, name, kind, folder_id, version, size_bytes }) => ({
            id,
            name,
            kind,
            folderId: folder_id,
            version,
            sizeBytes: size_bytes,
          })),
      );
    },
  );

  server.registerTool(
    "read_file",
    {
      description: "Read an Inkwell note, diagram or site manifest as JSON (up to 1 MiB).",
      annotations: readOnly,
      inputSchema: { id },
    },
    async ({ id }) => {
      const row = await files.findById(env, owner, id);
      if (!row) return result("File not found", true);
      if (row.kind === "file") return result("Binary uploads are unsupported", true);
      const blob = await env.R2.get(r2FileKey(row.id));
      if (!blob) return result("Missing file content", true);
      if (blob.size > maxBytes) return result("File exceeds 1 MiB", true);
      return result({ name: row.name, version: row.version, content: await blob.json() });
    },
  );
}

const sceneObject = z.record(z.string(), z.unknown());
const content = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("notes"), source: z.string() }),
  z.object({ kind: z.literal("drawio"), xml: z.string().min(1) }),
  z.object({
    kind: z.literal("excalidraw"),
    elements: z.array(sceneObject),
    appState: sceneObject.optional(),
    files: sceneObject.optional(),
  }),
]);

function registerCreate(server: McpServer, env: Env, owner: string) {
  server.registerTool(
    "create_file",
    {
      description: "Create Markdown, draw.io or Excalidraw content up to 1 MiB. Defaults to root.",
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        openWorldHint: false,
        idempotentHint: false,
      },
      inputSchema: { name: z.string().trim().min(1).max(200), folderId: id.optional(), content },
    },
    async ({ name, folderId, content }) => {
      if (folderId && !(await folders.existsForOwner(env, owner, folderId)))
        return result("Folder not found", true);
      const seed =
        content.kind === "excalidraw"
          ? normalizeImportedExcalidraw(content, name)
          : content.kind === "notes"
            ? { ...content, format: "markdown-v1" as const }
            : content;
      if (typeof seed === "string") return result(seed, true);
      const error = validateBlobForKind(content.kind, seed);
      if (error) return result(error, true);
      if (new TextEncoder().encode(JSON.stringify(seed)).length > maxBytes)
        return result("File exceeds 1 MiB", true);
      return result(await createFile(env, owner, folderId ?? null, name, content.kind, { seed }));
    },
  );
}

export async function handleMcp(request: Request, env: Env) {
  const origin = request.headers.get("Origin");
  if (origin && origin !== new URL(request.url).origin) return new Response(null, { status: 403 });
  const [owner, token] = env.MCP_ACCESS?.split(":") ?? [];
  const authorization = request.headers.get("Authorization") ?? "";
  if (!owner || !token || !timingSafeEqual(authorization, `Bearer ${token}`)) {
    return new Response(null, { status: 401, headers: { "WWW-Authenticate": "Bearer" } });
  }
  const user = await users.findById(env, owner);
  if (!user || user.disabled) return new Response(null, { status: 403 });
  const server = new McpServer({ name: "inkwell", version: "1.0.0" });
  registerReads(server, env, owner);
  registerCreate(server, env, owner);
  const transport = new HttpTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  await server.connect(transport);
  return transport.handleRequest(request);
}
