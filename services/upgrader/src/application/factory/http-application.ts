import Fastify, { type FastifyInstance } from "fastify";
import { errorHandler } from "@everything/errors/fastify";
import { requireAuthentication } from "@everything/security/fastify";
import type { TokenVerifier } from "@everything/security/token-verifier";
import { healthController } from "../../health/controller/health-controller.js";
import { strictRequestValidation } from "../../http/config/request-validation.js";
import { readinessController } from "../../readiness/controller/readiness-controller.js";
import type { ReleaseReadiness } from "../../readiness/interface/release-readiness.js";
import { upgradeController } from "../../upgrade/controller/upgrade-controller.js";
import type { UpgradeOperations } from "../../upgrade/interface/upgrade-operations.js";

/** Use cases and the caller checks supplied by the composition root. */
export interface HttpDependencies {
  /** Accepts only Everything's service account, for the upgrade routes. */
  readonly verifier: TokenVerifier;
  readonly upgrades: UpgradeOperations;
  /** Accepts only the artifact service's account, for the release readiness route alone. */
  readonly readinessVerifier: TokenVerifier;
  readonly readiness: ReleaseReadiness;
}

/**
 * Compose the API, reachable only inside the cluster. Everything's service account reaches the upgrade
 * routes; the artifact service's reaches only whether the release is committed. Each route set has its
 * own caller check in its own scope, so neither account reaches the other's routes.
 */
export async function createHttpApplication(
  dependencies: HttpDependencies,
): Promise<FastifyInstance> {
  const app = Fastify({
    bodyLimit: 4 * 1024,
    requestTimeout: 60_000,
    logger: { redact: ["req.headers.authorization"] },
    ajv: strictRequestValidation,
  });
  app.setErrorHandler(errorHandler);
  // The process serves nothing it must wait on, so it is ready once it listens.
  await healthController(app, async () => {});
  await app.register(
    async (scope) => {
      requireAuthentication(scope, dependencies.verifier);
      await upgradeController(scope, dependencies.upgrades);
    },
    { prefix: "/v1" },
  );
  await app.register(
    async (scope) => {
      requireAuthentication(scope, dependencies.readinessVerifier);
      await readinessController(scope, dependencies.readiness);
    },
    { prefix: "/v1" },
  );
  return app;
}
