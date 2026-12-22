import { ApplicationError } from "@everything/errors";

/** The requested backend capabilities cannot form a deployment. */
export class InvalidDeploymentCapabilitiesError extends ApplicationError {
  /** Tell the teammate how to fix the request. */
  constructor(problem: string) {
    super(400, "INVALID_DEPLOYMENT_CAPABILITIES", problem);
  }
}

/** The supplied memory settings cannot be used together or with the app's current settings. */
export class InvalidDeploymentMemoryError extends ApplicationError {
  /** Explain which memory setting needs to change. */
  constructor(problem: string) {
    super(400, "INVALID_DEPLOYMENT_MEMORY", problem);
  }
}

/** The supplied CPU settings conflict or fall outside the supported range. */
export class InvalidDeploymentCpuError extends ApplicationError {
  /** Explain which CPU setting needs to change. */
  constructor(problem: string) {
    super(400, "INVALID_DEPLOYMENT_CPU", problem);
  }
}

/** A deployment tried to set a variable the app service sets itself. */
export class ReservedVariableError extends ApplicationError {
  /** Name the reserved variable. */
  constructor(name: string) {
    super(
      400,
      "RESERVED_VARIABLE",
      `${name} is set by Everything and cannot be overridden.`,
    );
  }
}

/** The app's disk already exists with a different size. */
export class DiskSizeFixedError extends ApplicationError {
  /** Report the disk's size. */
  constructor(sizeGi: number) {
    super(
      409,
      "DISK_SIZE_FIXED",
      `This app's disk was created with ${sizeGi} GiB and cannot be resized. Deploy with diskGi ${sizeGi}, or null to run without it.`,
    );
  }
}
