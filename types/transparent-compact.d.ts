// Types for the runtime module we wrap. Upstream ships TypeScript sources that
// are written against an older Pi and do not satisfy this package's strict
// compiler settings, so the facade is typechecked against this narrow surface
// instead of pulling the whole runtime into the program.
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

declare const transparentCompact: (pi: ExtensionAPI) => void;
export default transparentCompact;