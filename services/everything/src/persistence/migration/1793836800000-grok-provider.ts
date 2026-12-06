import { TableCheck, type MigrationInterface, type QueryRunner } from "typeorm";

/** Allow a Grok plan sign-in beside the existing providers; no connection is created or changed. */
export class GrokProvider1793836800000 implements MigrationInterface {
  /** Widen the provider check to include Grok. */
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
          "provider IN ('chatgpt', 'grok', 'anthropic', 'xai', 'openai-compatible')",
      }),
    );
  }

  /**
   * Refuse to discard a signed-in Grok connection on rollback; the owner disconnects it first.
   * An unfinished sign-in holds only an unapproved code, so it is removed.
   */
  async down(runner: QueryRunner): Promise<void> {
    const saved = (await runner.query(
      "SELECT id FROM provider_connections WHERE provider = 'grok' AND configured LIMIT 1",
    )) as unknown[];
    if (saved.length)
      throw new Error("Disconnect Grok in Model providers before reverting");
    await runner.query(
      "DELETE FROM provider_connections WHERE provider = 'grok'",
    );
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
}
