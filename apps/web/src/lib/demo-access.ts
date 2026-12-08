import { createContext, useContext } from 'react';

/** What this visitor may do in a hosted demo. Local development: everything. */
export interface DemoAccess {
  /** The public demo without the owner password: browse only, no ingestion. */
  readOnly: boolean;
}

export const DemoAccessContext = createContext<DemoAccess>({ readOnly: false });

export const useDemoAccess = () => useContext(DemoAccessContext);
