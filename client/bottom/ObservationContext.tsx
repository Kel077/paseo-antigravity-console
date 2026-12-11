import { createContext, useContext } from "react";
import type { AgentObservation } from "../agents";

export const ObservationContext = createContext<AgentObservation | null>(null);

export function useObservation(): AgentObservation | null {
  return useContext(ObservationContext);
}
