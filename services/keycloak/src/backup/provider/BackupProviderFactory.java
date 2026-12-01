package everything.backup;

import org.keycloak.Config;
import org.keycloak.models.*;
import org.keycloak.services.resource.*;

/** A private, release-scoped capability. Keycloak owns every model change and its transaction. */
public final class BackupProviderFactory implements RealmResourceProviderFactory {
  public String getId() {
    return "everything-backup";
  }

  public RealmResourceProvider create(KeycloakSession session) {
    return new RealmResourceProvider() {
      public Object getResource() {
        return new RealmBackup(session);
      }

      public void close() {}
    };
  }

  public void init(Config.Scope scope) {}

  public void postInit(KeycloakSessionFactory factory) {}

  public void close() {}
}
