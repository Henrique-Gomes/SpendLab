import { SimulatorBuilder } from "@/components/simulator-builder";

/**
 * Single-transaction builder (`simulate-single-transaction`).
 *
 * A sub-route of the simulator: the five-area navigation is unchanged and the
 * simulator screen links here. The page is stateless — it renders the client form
 * and the form's result lives only in component state.
 */
export default function SimulatorOnePage() {
  return <SimulatorBuilder />;
}
