import type { DataSource } from "typeorm";
import { SelectionEntity } from "../schema/selection-entity.js";
import type { TargetSelection } from "../service/deployment-targets.js";

/** Persist only the target ID, scoped to the installation singleton. */
export class PostgresTargetSelection implements TargetSelection {
  constructor(private readonly database: DataSource) {}

  async read(): Promise<string> {
    return (
      (
        await this.database
          .getRepository(SelectionEntity)
          .findOneBy({ id: "installation" })
      )?.targetId ?? "local"
    );
  }

  async save(targetId: string): Promise<void> {
    await this.database
      .getRepository(SelectionEntity)
      .upsert({ id: "installation", targetId }, ["id"]);
  }
}
