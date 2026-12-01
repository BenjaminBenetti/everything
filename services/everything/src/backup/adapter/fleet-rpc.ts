import { Client, credentials } from "@grpc/grpc-js";
import protobuf from "protobufjs";
import { fleetProtocol } from "../model/fleet-protocol.js";

const schema = protobuf.parse(fleetProtocol).root;
export const definitionMethods = {
  Hello: ["HelloRequest", "HelloReply"],
  GetState: ["Ignored", "GetStateReply"],
  GetConfig: ["Ignored", "ConfigMessage"],
  ListKubeClusters: ["Ignored", "ListKubeClustersReply"],
  CreateFleet: ["CreateFleetRequest", "Ignored"],
  DestroyFleet: ["DestroyFleetRequest", "Ignored"],
  SetFleetSettings: ["SetFleetSettingsRequest", "Ignored"],
  SetConfig: ["ConfigMessage", "Ignored"],
} as const;
export type DefinitionMethod = keyof typeof definitionMethods;
export function fleetMessage(name: string) {
  return schema.lookupType("fleetgrpc." + name);
}
/** The existing Fleet host alone dials this pinned release's local daemon. A fresh-branches
 * request, host shell, worker operation, login or remote gRPC target is never needed. */
export class FleetDefinitionRpc {
  private readonly client: Client;
  constructor(socket: string) {
    this.client = new Client("unix:" + socket, credentials.createInsecure(), {
      "grpc.max_receive_message_length": 8 << 20,
      "grpc.max_send_message_length": 1 << 20,
    });
  }
  call(
    method: DefinitionMethod,
    body: object = {},
  ): Promise<Record<string, any>> {
    const [input, output] = definitionMethods[method].map(fleetMessage);
    return new Promise((resolve, reject) =>
      this.client.makeUnaryRequest(
        "/fleetgrpc.FleetService/" + method,
        (value: object) =>
          Buffer.from(input!.encode(input!.fromObject(value)).finish()),
        (bytes: Buffer) =>
          output!.toObject(output!.decode(bytes), { longs: String }),
        body,
        { deadline: Date.now() + 8000 },
        (err, result) => (err ? reject(err) : resolve(result!)),
      ),
    );
  }
  close() {
    this.client.close();
  }
}
