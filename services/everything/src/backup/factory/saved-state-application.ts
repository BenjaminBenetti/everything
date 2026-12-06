import type { ApplicationConfig } from "../../application/config/application-config.js";
import Fastify from "fastify";
import { createKeycloakTokenVerifier } from "@everything/security/keycloak";
import { KeycloakPasswordAuthentication } from "@everything/security/password-grant";
import { SessionCipher } from "@everything/security/session-cipher";
import type { DataSource } from "typeorm";
import { appClientSupportController } from "../../identity/controller/app-client-support-controller.js";
import { appIdentity } from "../../identity/service/app-identity.js";
import { PostgresSessionRepository } from "../../session/repository/postgres-session-repository.js";
import { SessionService } from "../../session/service/session-service.js";
import helmet from "@fastify/helmet";
import cookie from "@fastify/cookie";
import rateLimit from "@fastify/rate-limit";
import { errorHandler } from "@everything/errors/fastify";
import {
  healthController,
  type ReadinessCheck,
} from "../../health/controller/health-controller.js";
import { strictRequestValidation } from "../../http/config/request-validation.js";
import { SessionCookie } from "../../session/handler/session-cookie.js";
import type { SessionOperations } from "../../session/interface/session-operations.js";
import {
  backupController,
  type BackupConfig,
} from "../controller/backup-controller.js";

/** Serve the enrolled operator throughout a local write hold, using the ordinary session,
 * password grant, origin policy and private Settings routes. Also answers, for the artifact service
 * inside the cluster, which scoped app client protocol this image accepts: a constant, the same as
 * the ordinary process gives, that a restore's app resume needs while that process is stopped. */
export async function savedStateApplication(
  config: BackupConfig,
  sessions: SessionOperations,
  origin: string,
  readiness: ReadinessCheck,
) {
  const app = Fastify({ ajv: strictRequestValidation });
  app.setErrorHandler(errorHandler);
  await app.register(helmet);
  await app.register(cookie);
  await app.register(rateLimit, { global: false });
  await healthController(app, readiness);
  await appClientSupportController(app);
  await app.register(
    async (scope) =>
      backupController(scope, config, sessions, new SessionCookie(origin)),
    { prefix: "/v1/settings/backup" },
  );
  return app;
}

/** Verify the local human subject against the destination issuer and encrypted session store. */
export function savedStateSessions(
  config: Pick<
    ApplicationConfig,
    | "issuer"
    | "audience"
    | "jwksUrl"
    | "publicOrigin"
    | "protocolUrl"
    | "clientId"
    | "clientSecret"
    | "sessionEncryptionKey"
  >,
  database: DataSource,
) {
  const authentication = new KeycloakPasswordAuthentication(
    config,
    createKeycloakTokenVerifier({
      jwksUrl: config.jwksUrl,
      issuer: config.issuer,
      audience: config.audience,
      resolveIdentity: appIdentity,
    }),
  );
  const sessions = new SessionService(
    new PostgresSessionRepository(database, true),
    authentication,
    new SessionCipher(config.sessionEncryptionKey),
  );
  return { sessions, authentication };
}
