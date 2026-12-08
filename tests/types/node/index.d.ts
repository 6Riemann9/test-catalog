// 仅用于本仓库零 node_modules 环境下的 tsc --noEmit 静态检查，不会被拷贝到宿主业务项目
declare namespace NodeJS {
  interface ErrnoException extends Error {
    errno?: number;
    code?: string;
    path?: string;
    syscall?: string;
  }
  interface ProcessEnv {
    [key: string]: string | undefined;
  }
  interface Process {
    env: ProcessEnv;
  }
}

declare var process: NodeJS.Process;

interface BufferEncodingMap {
  utf8: string;
  "utf-8": string;
  ascii: string;
  latin1: string;
  hex: string;
  base64: string;
}

declare class Buffer extends Uint8Array {
  static from(str: string, encoding?: keyof BufferEncodingMap): Buffer;
  static byteLength(str: string, encoding?: keyof BufferEncodingMap): number;
  subarray(start?: number, end?: number): Buffer;
  toString(encoding?: keyof BufferEncodingMap, start?: number, end?: number): string;
}

declare module "node:fs" {
  export interface StatsLike {
    isSymbolicLink(): boolean;
    isDirectory(): boolean;
    isFile(): boolean;
  }
  export function existsSync(path: string): boolean;
  export function mkdirSync(path: string, options?: { recursive?: boolean }): string | undefined;
  export function mkdtempSync(prefix: string): string;
  export function rmSync(path: string, options?: { recursive?: boolean; force?: boolean }): void;
  export function rmdirSync(path: string): void;
  export function unlinkSync(path: string): void;
  export function lstatSync(path: string): StatsLike;
}

declare module "node:os" {
  export function tmpdir(): string;
  export function platform(): string;
}

declare module "node:path" {
  export function resolve(...paths: string[]): string;
  export function join(...paths: string[]): string;
}

declare module "node:child_process" {
  export interface ExecFileSyncOptions {
    encoding?: string;
    stdio?: unknown;
  }
  export function execFileSync(file: string, args?: readonly string[], options?: ExecFileSyncOptions): string;
}
