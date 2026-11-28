/** Fleet v3.2.0-beta wire fields for reusable definitions. Worker and runtime message contents
 * are skipped by the decoder. Mutation replies are discarded. */
export const fleetProtocol = `syntax = "proto3";
package fleetgrpc;
enum BackendType {
  BACKEND_TYPE_UNSPECIFIED = 0;
  BACKEND_TYPE_DEVCONTAINER = 1;
  BACKEND_TYPE_CODER = 2;
  BACKEND_TYPE_CODESPACES = 3;
  BACKEND_TYPE_KUBERNETES = 4;
}
message FleetSettings {
  bool claude_code_mount = 1;
  bool codex_mount = 2;
  bool gh_mount = 3;
  optional string home_dir = 4;
  optional bool prefer_fleet_launch = 5;
  bool buildkit_server = 6;
  repeated string custom_mounts = 7;
  bool deb_cache_server = 8;
  bool image_cache_server = 9;
  bool auggie_mount = 10;
  repeated LayoutPreset layout_presets = 11;
  repeated Agent agents = 12;
  repeated Trigger triggers = 13;
  optional string coder_template = 14;
  optional string coder_preset = 15;
  optional string coder_workspace_name = 16;
  repeated CoderParameter coder_parameters = 17;
  bool fleet_mcp = 18;
  map<string, string> custom_mount_host_folders = 19;
}
message CoderParameter {
  string name = 1;
  string value = 2;
  optional string default_value = 3;
  optional string display_name = 4;
  optional string description = 5;
  optional string type = 6;
}
message LayoutPreset {
  string name = 1;
  string layout = 2;
  repeated string pane_commands = 3;
}
message Agent {
  string name = 1;
  string command = 2;
  string system_prompt = 4;
  BackendType backend = 5;
  string kube_cluster = 7;
}
message Trigger {
  string name = 1;
  string type = 2;
  repeated string agent_names = 3;
  string prompt = 4;
  string cron = 5;
  string webhook_name = 6;
  string filter_type = 7;
  string regex = 8;
  string json_path = 9;
  string json_value = 10;
  bool disabled = 11;
  string script = 12;
}
message GeneralSettings {
  optional bool tmux_vim_keys = 1;
  optional bool show_help_text = 2;
}
message AgentSettings {
  string tool_selection = 1;
}
message DotfilesSettings {
  bool auto_install = 1;
  optional string repo = 2;
  optional string install_script = 3;
}
message CodespacesSettings {
  optional string machine = 1;
  optional string idle_timeout = 2;
  optional string devcontainer_path = 3;
}
message BrowserSettings {
  optional bool multiple_browsers_per_fleet = 1;
  optional bool auto_switch = 2;
}
message RemoteMcpSettings {
  bool enabled = 1;
  string gateway_url = 2;
  bool fleet_enabled = 3;
  bool webhook_enabled = 4;
  string fleet_mode = 5;
  optional bool image_registry_enabled = 6;
}
message MicSettings {
  bool enabled = 1;
  string device = 2;
  optional string client = 3;
}
message OutputSettings {
  bool enabled = 1;
  string client = 2;
  string device = 3;
}
message ThemeSettings {
  string name = 1;
}
message ClaudeCodeSettings {
  optional bool status_mod = 1;
}
message Config {
  GeneralSettings general = 1;
  AgentSettings agent = 2;
  DotfilesSettings dotfiles = 3;
  CodespacesSettings codespaces = 5;
  BrowserSettings browser = 6;
  BackendType default_backend = 7;
  RemoteMcpSettings remote_mcp = 8;
  MicSettings mic = 21;
  ThemeSettings theme = 22;
  ClaudeCodeSettings claude_code = 23;
  OutputSettings output = 24;
  string default_kube_cluster = 25;
}
message KubeCluster {
  string id = 1;
  string display_name = 2;
  string context = 3;
  repeated string kubeconfig_paths = 4;
  string namespace = 5;
  string server = 6;
  string cluster_uid = 7;
  repeated string extra_path = 8;
  repeated string plugin_env = 9;
  string storage_class = 10;
  string disk_size = 11;
  optional bool auto_expand_disk = 12;
  string snapshot_class = 13;
  string clone_method = 14;
  string clone_consistency = 15;
  bool backup_workspace_on_stop = 16;
  bool node_local_ack = 17;
  string shared_storage_class = 18;
  string share_size = 19;
  string share_retention = 20;
  string cache_storage_class = 22;
  KubeCacheSizes cache_sizes = 23;
  KubeServiceImages service_images = 24;
  optional bool allow_shared_buildkit = 25;
  bool delete_cache_volumes_on_destroy = 26;
  string dind_address_pool = 27;
  optional bool block_metadata = 28;
  KubeResources resources = 29;
  string memory_limit = 30;
  map<string, string> node_selector = 31;
  repeated KubeToleration tolerations = 32;
  optional bool allow_privileged = 33;
  string debug_capabilities = 34;
  string runtime_class = 35;
  string service_account = 36;
  string pod_overrides_yaml = 37;
  bool protect_from_drain = 38;
  string host_gateway = 39;
  int32 max_instances = 40;
  string max_total_disk = 41;
  string automation_fire_interval = 42;
  optional int32 automation_max_per_agent = 43;
  KubeImageSettings image = 44;
  string rebuild_export = 45;
  Ignored created_at = 46;
  Ignored updated_at = 47;
  Ignored verified_at = 48;
  int64 revision = 49;
}
message KubeResources {
  string cpu_request = 1;
  string memory_request = 2;
  string autopilot_memory = 3;
  string cpu_limit = 4;
}
message KubeToleration {
  string key = 1;
  string operator = 2;
  string value = 3;
  string effect = 4;
  optional int64 toleration_seconds = 5;
}
message KubeCacheSizes {
  string buildkit = 1;
  string debcache = 2;
  string imagecache = 3;
}
message KubeServiceImages {
  string buildkit = 1;
  string buildkit_rootless = 2;
  string debcache = 3;
  string imagecache = 4;
  string dind = 5;
}
message KubeImageSettings {
  string mode = 1;
  string registry = 2;
  bool insecure_registry = 3;
  repeated string pull_secrets = 4;
  optional bool managed_pull_secret = 5;
  string builder = 6;
  string platform = 7;
  string retention = 8;
  optional int32 upload_pace_percent = 9;
}
message Ignored {}
message HelloRequest { string client_version = 1; }
message HelloReply { string server_version = 1; }
message Fleet { string name = 1; string remote = 2; FleetSettings settings = 3; repeated Ignored instances = 4; }
message State { map<string, Fleet> fleets = 1; }
message GetStateReply { State state = 1; }
message ConfigMessage { Config config = 1; }
message CreateFleetRequest { string name = 1; string remote = 2; }
message DestroyFleetRequest { string name = 1; }
message SetFleetSettingsRequest { string fleet = 1; FleetSettings settings = 2; }
message ClusterStatus { KubeCluster cluster = 1; }
message ListKubeClustersReply { repeated ClusterStatus clusters = 1; }`;
