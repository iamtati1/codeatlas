import type { ReactNode } from 'react';

export interface ProfileProps {
    name: string;
    children?: ReactNode;
}

export const Profile = ({ name, children }: ProfileProps): JSX.Element => (
    <section aria-label={name}>
        <h1>{name}</h1>
        {children}
    </section>
);

export function useGreeting<T extends string>(name: T): `Hello ${T}` {
    return `Hello ${name}`;
}

const Lazy = () => import('./Settings');

export { Lazy as LazySettings };
