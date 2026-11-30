import { readFile } from 'node:fs/promises';
import type { Pool } from 'pg';

export interface User {
    id: string;
    email: string;
}

export type UserId = User['id'];

export enum Role {
    Admin = 'admin',
    Member = 'member',
}

export abstract class Repository<T> {
    protected abstract table: string;

    abstract find(id: string): Promise<T | null>;
}

export class UserService extends Repository<User> implements Disposable {
    protected table = 'users';
    static instances = 0;

    constructor(private readonly pool: Pool) {
        super();
    }

    async find(id: string): Promise<User | null> {
        const result = await this.pool.query('SELECT 1', [id]);
        return result.rows[0] ?? null;
    }

    get count(): number {
        return UserService.instances;
    }

    private handle = async (event: string): Promise<void> => {
        function log() {}
        log();
    };

    [Symbol.dispose](): void {}
}

export function parse(input: string): User;
export function parse(input: Buffer): User;
export function parse(input: string | Buffer): User {
    return JSON.parse(String(input)) as User;
}

export const loadConfig = async (path: string): Promise<string> =>
    readFile(path, 'utf8');

export namespace Validation {
    export function isEmail(value: string): boolean {
        return value.includes('@');
    }
}

export default class AppServer {}
