import type { FastifyInstance, FastifyRequest } from "fastify";

const maintenance = new Set(
  [
    "status",
    "export",
    "import",
    "part",
    "prepare",
    "replace",
    "download",
    "cancel",
  ].map((action) => "/v1/settings/backup/" + action),
);

/** Drain ordinary API handlers, response streams and scheduled passes before local storage
 * changes. Detached conversations and Fleet's native scheduler have separate lifetimes. */
export class RuntimeAdmission {
  private parked = false;
  private active = 0;
  private drained: (() => void) | undefined;
  private readonly afterRequests: (() => Promise<void>)[] = [];

  /** Stop detached work only after its last admitting handler has finished. */
  onDrain(work: () => Promise<void>) {
    this.afterRequests.push(work);
  }

  private enter() {
    if (this.parked) return;
    this.active++;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (--this.active === 0) this.drained?.();
    };
  }
  async park() {
    this.parked = true;
    if (!this.active && !this.afterRequests.length) return;
    let timer: NodeJS.Timeout | undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        this.drained = () => {
          Promise.all(this.afterRequests.map((work) => work())).then(
            () => resolve(),
            reject,
          );
        };
        if (!this.active) this.drained();
        timer = setTimeout(
          () =>
            reject(
              new Error("Active requests or scheduled writes did not drain."),
            ),
          60000,
        );
      });
    } finally {
      clearTimeout(timer);
      this.drained = undefined;
    }
  }
  unpark() {
    this.parked = false;
  }
  /** Already-running scheduled passes finish, while new timer ticks wait until admission reopens. */
  async periodic(work: () => Promise<void>) {
    const release = this.enter();
    if (!release) return;
    try {
      await work();
    } finally {
      release();
    }
  }
  install(app: FastifyInstance) {
    const streams = new WeakMap<FastifyRequest, () => void>();
    const exempt = (route: string | undefined) =>
      route !== undefined &&
      (maintenance.has(route) ||
        route === "/health/ready" ||
        route === "/health/live");
    app.addHook("onRequest", async (req, reply) => {
      if (exempt(req.routeOptions.url)) return;
      const release = this.enter();
      if (!release) return reply.header("Retry-After", "3").code(503).send();
      streams.set(req, release);
      reply.raw.once("close", release);
    });
    app.addHook("onResponse", async (req, reply) => {
      const release = streams.get(req);
      if (release) {
        reply.raw.off("close", release);
        release();
        streams.delete(req);
      }
    });
    app.addHook("onRoute", (opts) => {
      if (exempt(opts.url)) return;
      const handle = opts.handler,
        gate = this;
      opts.handler = async function (req, reply) {
        const release = gate.enter();
        if (!release) return reply.header("Retry-After", "3").code(503).send();
        try {
          return await handle.call(this, req, reply);
        } finally {
          release();
        }
      };
    });
  }
}
