import { createContext, useContext } from "react";

const ViewportContext = createContext<boolean>(false);

export const ViewportProvider = ViewportContext.Provider;

export function useCompactViewport(): boolean {
  return useContext(ViewportContext);
}
