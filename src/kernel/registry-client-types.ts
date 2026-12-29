import type { Stamp, Key } from "./types.js";

export type RegistryClientPin = {
  from: string; sha256: string; version: 1; name: string; revision: number;
};

export type RegistryClientPolicy = {
  version: 1; revision: number; project: string; store: string;
  settingsVersion: 4; coreVersions: string[]; registry: "local"; exclusivity: "task";
  projectHash: string; policyHash: string;
  delivery: { target: string; server: string } & (
    | { strategy: "stage"; dependency: "delivered"; stageDependency: "delivered" }
    | { strategy: "plan" | "group" | "incremental" | "manual";
        dependency: "delivered" | "done"; stageDependency: "delivered" | "done" }
  );
};

export type RegistryClientProfile = Pick<RegistryClientPin, "version" | "name" | "revision"> & {
  protocol: 1; expiresAt: number; sourceId: string; serviceRevision: string;
  policy: RegistryClientPolicy;
  loginOrigin: string; registryOrigin: string; ca: string; clientCa: string;
  identity: {
    server: string; project: number; authorizationUrl: string; redirectUri: string;
    clientId: string; scope: "read_user"; context: string; certificatePrefix: string;
    maxLifetimeSeconds: number;
  };
  conventions: { prefix?: string; owner?: "decimal" | "text" };
  writes?: { ids: string[]; actions: RegistryClientCommand["action"][] };
};

export type RegistryClientLoginProof = { state: string; csr: string; code: string; verifier: string };
export type RegistryClientIdentity = { userId: number; workspace: string; session: string };
export type RegistryClientStatus = {
  name: string; project: string; revision: number; version: 1; profileExpiresAt: number;
  session: "active" | "absent" | "revoking" | "pending";
  remote: "checked" | "notChecked"; userId?: number; expiresAt?: number;
};

export type RegistryClientLogout =
  | { revoked: true } | { expired: true; revoked: false } | { session: "absent"; revoked: false };

type Reason = { code: string; expiresAt?: number };
export type RegistryClientResult<T> =
  | { status: "READY"; value: T }
  | { status: "BLOCKED" | "UNKNOWN"; reasons: Reason[] };

type SharedKey = Key & { kind: "shared"; sourceId: string };
type OperationRef = { operationId: string; digest: string };
type Fence = { unit: string; leaseId: string; leaseGeneration: number };
type Subjects = {
  activate: string;
  revise: string;
  claim: { unit: string };
  begin: Fence & { branch: string; head: string; materials: string };
  renew: Fence;
  release: Fence;
  finish: Fence & { sha: string };
  recover: { operationId: string };
  verify: { mode: "final"; publication?: OperationRef };
  complete: { verification: string };
};
type Existing = { [A in keyof Subjects]: {
  action: A; key: SharedKey; subject: Subjects[A]; expected: Stamp;
} }[keyof Subjects];
export type RegistryClientCommand = Existing | {
  action: "attach"; key: Pick<SharedKey, "kind" | "id">; subject: string; expected?: never;
};

type Approval<C extends RegistryClientCommand> = C extends RegistryClientCommand ?
  OperationRef & { command: C } & (
    C["action"] extends "begin" | "finish" | "recover" ? { confirmation: OperationRef & { expected: Stamp } } :
    C["action"] extends "complete" ? { confirmation: { archiveHash: string } } :
    { confirmation?: never }
  ) : never;
export type RegistryClientApproval = Approval<RegistryClientCommand>;

type Notice = { storage:string; readers:string; publication:string };
type Mark = { operationId:string; unit:string; author:number; sha:string; branch:string; path:string;
  before:string; after:string; beforeHash:string; afterHash:string } & (
    {state:"pending"} | {state:"confirmed"; publisher:number; head:string}
  );
export type RegistryClientOperationEvidence = { sha256:string } & (
  | { attachNotice:Notice; originalFinish?:never }
  | { originalFinish:{operationId:string; key:SharedKey; expected:Stamp;
      unit:string; sha:string; author:number; publication?:Mark}; attachNotice?:never }
);
export type RegistryClientEvidenceOptions = {
  profile:string; confirm:NonNullable<RegistryClientOptions["confirm"]>;
  storage?:RegistryClientOptions["storage"]; clock?:RegistryClientOptions["clock"]; signal?:AbortSignal;
};
export type RegistryClientPreview = {
  project:string; store:string; sourceId:string; approved:RegistryClientApproval;
  route:{status:"READY"; reasons:[]; key:RegistryClientCommand["key"]} & Partial<Notice>;
  terms?:{leaseSeconds:1800; renewAfterSeconds:600; userId:number};
  archive?:{base:string; path:string; changes:{
    path:string; before:string|null; after:string|null; content:string|null
  }[]};
};
type Duration = { renewAt:number; expiresAt:number };
type LeaseResult = {
  lease?:Fence & Duration; current?:Duration & {stamp:Stamp; now:number}; replayed?:true;
};
export type RegistryClientReceipt = Recipient & {status:"READY"; stamp:Stamp} & (
  | ({action:"begin"; canEdit:true; lease:Fence & Duration;
        current:Duration & {stamp:Stamp; now:number}; replayed?:never})
  | ({canEdit:false} & (
    | {action:"attach"|"activate"|"revise"}
    | ({action:"claim"|"begin"|"renew"|"release"} & LeaseResult)
    | {action:"finish"|"recover"; publication:Mark}
    | {action:"verify"; publication?:OperationRef}
    | {action:"complete"; receipt:{id:string; sha256:string}; verification:string; archiveHash:string}
  ))
);
export type RegistryClientOperation = RegistryClientResult<{canEdit:false} & (
  | {receipt:Extract<RegistryClientReceipt,{canEdit:false}>; reconciliation?:never}
  | {receipt?:never; reconciliation:Exclude<RegistryClientReconciliation,{decision:"verificationRequired"}>}
)> | {status:"UNKNOWN"; partial:true; blocked:true; reasons:Reason[];
  summary?:RegistryClientSummary; reconciliation?:Extract<RegistryClientReconciliation,{decision:"verificationRequired"}>};

type Recipient = OperationRef & { sourceId: string; audience: string };
export type RegistryClientSummary = Recipient & {
  visibility: "summary"; action: RegistryClientCommand["action"]; status: "READY";
};

// Решение S-08 проверяется по сохранённому намерению отдельно от квитанции.
type Intent<C extends RegistryClientCommand> = C extends RegistryClientCommand ?
  Recipient & { owner: number } & Pick<C, "action" | "key" | "expected"> : never;
export type RegistryClientReconciliation =
  | (Intent<RegistryClientCommand> & (
    { decision: "confirmed"; evidence: string } |
    { decision: "noEffect"; revoked: true; inactive: true; evidence: string }
  ))
  | (Intent<Extract<Existing, {action:"complete"}>> & {
    decision: "verificationRequired"; phase: "published"; target: string; evidence: string;
  });

type Publication = { unit: string; operationId: string; author: number } & (
  { state: "confirmed"; publisher: number; head: string } |
  { state: "pending"; message: string } | { state: "unknown" }
);
type Row = {
  key: Key & { kind: "local" | "shared"; sourceId: string };
  state: "draft" | "active" | "preparing" | "completed" | "cancelled" | "superseded";
  archived: boolean; leases: { unit: string; owner: string; expiresAt: number }[];
  history?: { type: string; subject: string; actor: string }[];
  stamp?: Stamp; publication?: Publication;
};

export type RegistryClientSection = { readAt: string; reasons: Reason[] } & (
  | { status: "READY"; rows: (Row & { nextAction: "history" })[] }
  | { status: "UNKNOWN" | "BLOCKED"; rows?: never; occupancy?: "UNKNOWN" }
  | { status: "UNKNOWN"; stale: true; asOf: string; occupancy: "UNKNOWN";
      rows: (Row & { nextAction?: never })[] }
);
export type RegistryClientList = {
  status: "READY" | "BLOCKED" | "UNKNOWN"; partial: boolean; reasons: Reason[];
} & ({ local: RegistryClientSection; shared?: RegistryClientSection } |
     { shared: RegistryClientSection; local?: RegistryClientSection } |
     { status: "BLOCKED" | "UNKNOWN"; partial: true; local?: never; shared?: never });

type Route = "/login/begin" | "/login/confirm" | "/login/logout" | "/v1/plans" |
  "/v1/preview" | "/v1/apply" | `/v2/operations/${string}`;
type Snapshot = { generation: number; bytes: Uint8Array };
type Endpoint = {
  request(profile: RegistryClientProfile, route: Route, payload: Uint8Array | undefined,
    limits: { timeoutMs: number; maxBytes: number }, signal: AbortSignal):
    Promise<{ statusCode: number; bytes: Uint8Array }>;
};
export type RegistryClientOptions = {
  root?: string;
  signal?: AbortSignal;
  local: {
    readLocal(root: string, policy: RegistryClientPolicy, signal: AbortSignal): Promise<RegistryClientSection>;
    checkLocalId(root: string, policy: RegistryClientPolicy, id: string): Promise<"free" | "occupied" | "unknown">;
  };
  clock: { now(): number; monotonic(): number; skewMs?: number };
  bootstrap?(from: string, signal: AbortSignal): Promise<RegistryClientResult<Uint8Array>>;
  confirm?(summary: Readonly<Record<string, unknown>>, signal: AbortSignal): boolean | Promise<boolean>;
  storage: {
    checkPath?(): boolean;
    exclusive<T>(name: string, work: (guard: () => void) => Promise<RegistryClientResult<T>>):
      Promise<RegistryClientResult<T>>;
    snapshot(name: string): Promise<RegistryClientResult<Snapshot>>;
    update(name: string, expectedGeneration: number, change: (bytes: Uint8Array) => Uint8Array):
      Promise<RegistryClientResult<Snapshot>>;
  };
  onLocal?: (section: RegistryClientSection, signal: AbortSignal) => void;
} & ({
  profile: string;
  transport: Endpoint & {
    withIdentity(pair: {cert: string; key: string}, profile: RegistryClientProfile): Endpoint;
  };
  verifyList(bytes: Uint8Array, profile: RegistryClientProfile, audience: string): boolean | Promise<boolean>;
  browser: { open(loopbackUrl: string, signal: AbortSignal): Promise<void> };
} | { profile?: never; transport?: never; browser?: never });

export type RegistryClientInstall = { from: string; sha256: string; replacePolicy?: boolean };
export type RegistryClientLogin = RegistryClientInstall & { replaceProfile?: boolean };
export type RegistryClientFilter = {
  scope: "local" | "shared" | "all"; state?: Row["state"]; archive?: boolean; history?: boolean;
} & ({ mine?: boolean; owner?: never } | { mine?: false; owner: string });

export interface RegistryClient {
  installPolicy(input: RegistryClientInstall): Promise<RegistryClientResult<RegistryClientPolicy>>;
  login(input?: RegistryClientLogin): Promise<RegistryClientResult<RegistryClientStatus>>;
  logout(): Promise<RegistryClientResult<RegistryClientLogout>>;
  status(input?: { check?: boolean }): Promise<RegistryClientResult<RegistryClientStatus>>;
  list(input: RegistryClientFilter): Promise<RegistryClientList>;
  preview(command:RegistryClientCommand): Promise<RegistryClientResult<RegistryClientPreview>>;
  apply(approved:RegistryClientApproval): Promise<RegistryClientResult<RegistryClientReceipt>>;
  operation(input:{operationId:string}): Promise<RegistryClientOperation>;
  close(): void;
}
