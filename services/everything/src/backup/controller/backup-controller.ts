import type { FastifyInstance, FastifyRequest } from "fastify";
import type { PasswordAuthentication } from "@everything/security/password-grant";
import { backupLimits } from "@everything/settings-contracts/backup";
import type { SessionCredentials } from "@everything/security/browser";
import type { SessionOperations } from "../../session/interface/session-operations.js";
import type { SessionCookie } from "../../session/handler/session-cookie.js";
import { BackupOperatorRequired } from "../error/backup-errors.js";
import { backupSession, confirmOperator } from "../service/backup-authority.js";
import { BackupHelper } from "../adapter/backup-helper.js";
import {
  exportBody,
  importBody,
  replaceBody,
  partQuery,
  type ExportBody,
  type ImportBody,
  type ReplaceBody,
  type PartQuery,
} from "../schema/backup-request.js";

/** Backup authority is an issuer-verified subject set by the deployment, outside imported data. */
export interface BackupConfig {
  readonly operator: string;
  readonly socket: string;
  readonly authentication: PasswordAuthentication;
}

/** Register in a private sibling of the documented model/app API. Every command, including the
 * browser-managed download POST, requires an exact origin and the same server-side browser session. */
export async function backupController(
  app: FastifyInstance,
  config: BackupConfig,
  sessions: SessionOperations,
  cookie: SessionCookie,
) {
  const helper = new BackupHelper(config.socket);
  const bindings = new WeakMap<FastifyRequest, string>();
  const binding = (req: FastifyRequest) => bindings.get(req)!;
  const sensitive = { rateLimit: { max: 8, timeWindow: "1 minute" } };
  async function confirm({ username, password }: SessionCredentials) {
    if (
      !(await confirmOperator(
        config.operator,
        { username, password },
        config.authentication,
      ))
    )
      throw new BackupOperatorRequired();
  }
  app.addHook("onRequest", async (req, reply) => {
    reply.header("Cache-Control", "no-store");
    cookie.requireOrigin(req);
    const session = await backupSession(
      config.operator,
      req.headers.authorization,
      cookie.read(req),
      sessions,
    );
    if (!session) throw new BackupOperatorRequired();
    bindings.set(req, session);
  });
  app.addContentTypeParser(
    "application/octet-stream",
    { parseAs: "buffer", bodyLimit: backupLimits.partBytes },
    (_req, data, done) => done(null, data),
  );
  // A native form POST lets the browser stream to a file on mobile and desktop.
  app.addContentTypeParser(
    "application/x-www-form-urlencoded",
    { parseAs: "string", bodyLimit: 16 },
    (_req, _data, done) => done(null, null),
  );
  app.post<{ Body: ExportBody }>(
    "/export",
    { config: sensitive, schema: { body: exportBody } },
    async (req, reply) => {
      const body = req.body;
      await confirm(body);
      return helper.send("export", binding(req), reply, {
        recoveryKey: body.recoveryKey,
      });
    },
  );
  app.post<{ Body: ImportBody }>(
    "/import",
    { config: sensitive, schema: { body: importBody } },
    async (req, reply) => {
      await confirm(req.body);
      return helper.send("import", binding(req), reply, {
        recoveryKey: req.body.recoveryKey,
        size: req.body.size,
      });
    },
  );
  app.post<{ Querystring: PartQuery; Body: Buffer }>(
    "/part",
    { bodyLimit: backupLimits.partBytes, schema: { querystring: partQuery } },
    async (req, reply) => {
      if (!Buffer.isBuffer(req.body)) return reply.code(415).send();
      return helper.send(
        "part",
        binding(req),
        reply,
        req.body,
        req.query.offset,
      );
    },
  );
  app.post<{ Body: ReplaceBody }>(
    "/replace",
    { config: sensitive, schema: { body: replaceBody } },
    async (req, reply) => {
      await confirm(req.body);
      return helper.send("replace", binding(req), reply, {
        confirmation: req.body.confirmation,
        phrase: req.body.phrase,
      });
    },
  );
  for (const command of ["status", "prepare", "download", "cancel"] as const) {
    app.post("/" + command, async (req, reply) =>
      helper.send(command, binding(req), reply),
    );
  }
}
