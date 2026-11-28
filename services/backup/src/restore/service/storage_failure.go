// Storage failures expose a fixed category to the operator while keeping paths, upstream errors
// and native credentials inside the coordinator.
package service

import "errors"

type StorageFailure struct {
	Store string
	Cause error
}

func (e *StorageFailure) Error() string { return "backup storage requires attention: " + e.Store }
func (e *StorageFailure) Unwrap() error { return e.Cause }

func FailureStore(err error) string {
	var e *StorageFailure
	if errors.As(err, &e) {
		switch e.Store {
		case "runtime", "workspace-runtime", "everything", "workspaces", "artifacts", "content", "images", "app-disks", "app-databases", "credentials", "realm", "fleet-definitions", "telemetry":
			return e.Store
		}
	}
	return ""
}
