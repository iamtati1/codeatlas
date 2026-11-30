import React, { useState } from 'react';

export function Counter({ initial = 0 }) {
    const [count, setCount] = useState(initial);

    return (
        <button type="button" onClick={() => setCount(count + 1)}>
            Clicked {count} times
        </button>
    );
}

export default function App() {
    return <Counter initial={1} />;
}
