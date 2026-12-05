import { TableCheck, type MigrationInterface, type QueryRunner } from "typeorm";

/** Allow an xAI connection beside the existing providers; no connection is created or changed. */
export class XaiProvider1793750400000 implements MigrationInterface {
  /** Widen the provider check to include xAI. */
  async up(runner: QueryRunner): Promise<void> {
    await runner.dropCheckConstraint(
      "provider_connections",
      "provider_connections_provider_check",
    );
    await runner.createCheckConstraint(
      "provider_connections",
      new TableCheck({
        name: "provider_connections_provider_check",
        expression:
          "provider IN ('chatgpt', 'anthropic', 'xai', 'openai-compatible')",
      }),
    );
  }

  /** Refuse to discard a saved xAI key on rollback; the owner disconnects it first. */
  async down(runner: QueryRunner): Promise<void> {
    const saved = (await runner.query(
      "SELECT id FROM provider_connections WHERE provider = 'xai' LIMIT 1",
    )) as unknown[];
    if (saved.length)
      throw new Error("Disconnect xAI in Model providers before reverting");
    await runner.dropCheckConstraint(
      "provider_connections",
      "provider_connections_provider_check",
    );
    await runner.createCheckConstraint(
      "provider_connections",
      new TableCheck({
        name: "provider_connections_provider_check",
        expression: "provider IN ('chatgpt', 'anthropic', 'openai-compatible')",
      }),
    );
  }
}
