export const KBI_SCHEMA = 'kbi/1';
export const KBI_ENDPOINT_PATH = '/api/keyboard-info';

export type KbiVerdict = 'receiver' | 'platform' | 'platform-new' | 'via' | 'vendor' | 'none' | 'unknown';
export type KbiHid = 'full' | 'read' | 'empty' | 'skipped';

export interface KbiEndpoint {
  direction: 'in' | 'out';
  type: 'bulk' | 'interrupt' | 'isochronous';
  packetSize: number;
}

export interface KbiInterface {
  number: number;
  class: number | null;
  subclass: number | null;
  protocol: number | null;
  endpoints: KbiEndpoint[];
}

export interface KbiReportSize {
  id: number;
  bytes: number;
}

export interface KbiCollection {
  usagePage: number;
  usage: number;
  inputs: KbiReportSize[];
  outputs: KbiReportSize[];
  features: KbiReportSize[];
}

export interface KbiDevice {
  vendorId: number;
  productId: number;
  maker: string;
  product: string;
  deviceVersion: string;
  usbVersion: string | null;
}

export interface KbiReport {
  schema: 'kbi/1';
  app: string;
  source: 'web' | 'desktop';
  os: 'windows' | 'macos' | 'linux' | 'other';
  createdAt: string;
  device: KbiDevice;
  interfaces: KbiInterface[];
  hid: KbiHid;
  collections: KbiCollection[];
  verdict: KbiVerdict;
  user: { model: string; software: string };
}
