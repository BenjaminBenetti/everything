import type {
  CurrentSecret,
  Receipt,
  SecretAddress,
  SecretValue,
} from "../model/secret-address.js";

/** Read and replace only a named app-owned webhook or versioned grant in this release. */
export interface NamedSecrets {
  read(address: SecretAddress): Promise<CurrentSecret | null>;
  replace(
    address: SecretAddress,
    previous: Receipt | null,
    next: SecretValue | null,
  ): Promise<void>;
}
