declare module 'virtual:config' {
    export const apiUrl: string;
    export function reload(): void;
}

declare global {
    interface Window {
        __APP_STATE__: unknown;
    }
}

declare function track(event: string): void;

export declare class Telemetry {
    send(payload: object): void;
}

export {};
