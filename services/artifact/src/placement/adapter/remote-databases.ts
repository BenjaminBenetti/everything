import { DataSource } from "typeorm";
import { PostgresArtifactDatabases } from "../../database/adapter/postgres-artifact-databases.js";
import type { ArtifactDatabases } from "../../database/interface/artifact-databases.js";
import type { RemoteProfile } from "../config/remote-profile.js";
import { DeploymentTargetError } from "../error/placement-errors.js";

/** Open a bounded, TLS-verified connection to the remote app-data database only on demand. */
export class RemoteDatabases implements ArtifactDatabases {
  private pending?: Promise<DataSource>;
  constructor(private readonly settings: RemoteProfile["database"]) {}

  private connection() {
    const s = this.settings;
    if (!s)
      throw new DeploymentTargetError(
        "Configure a private app-data database on the remote target first.",
      );
    this.pending ??= new DataSource({
      type: "postgres",
      host: s.host,
      port: s.port,
      database: s.name,
      username: s.username,
      password: s.password,
      ssl: { ca: s.ca, rejectUnauthorized: true },
      poolSize: 2,
      extra: { connectionTimeoutMillis: 5000 },
      synchronize: false,
      logging: false,
    })
      .initialize()
      .catch(() => {
        delete this.pending;
        throw new DeploymentTargetError(
          "Check the remote app-data database connection, TLS certificate and provisioner account.",
        );
      });
    return this.pending;
  }

  private async adapter() {
    const database = await this.connection();
    const settings = this.settings!;
    return new PostgresArtifactDatabases(database, {
      host: settings.podHost,
      port: settings.port,
      database: settings.name,
    });
  }

  async verify(): Promise<void> {
    const database = await this.connection();
    try {
      const rows = await database.query(
        "SELECT rolcreaterole AND has_database_privilege(current_user, current_database(), 'CREATE') AS ready FROM pg_roles WHERE rolname = current_user",
      );
      if (!rows[0]?.ready) throw new Error();
    } catch {
      throw new DeploymentTargetError(
        "Check the provisioner’s role and CREATE privilege in the remote app-data database.",
      );
    }
  }
  async ensure(id: string, password: string) {
    return {
      ...(await (await this.adapter()).ensure(id, password)),
      sslMode: "verify-full" as const,
    };
  }
  async exists(id: string) {
    return this.settings ? (await this.adapter()).exists(id) : false;
  }
  async remove(id: string) {
    if (this.settings) await (await this.adapter()).remove(id);
  }
  async close() {
    if (this.pending) await (await this.pending).destroy();
  }
}
