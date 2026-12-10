import { Office, type OfficeProps } from "../office/index";
import { Office7 } from "../office7";
import { OfficeCreative } from "../officeCreative";
import { useOfficeVersion } from "./officeVersion";
import "./officeShared.css";

/** Drop-in office: routes between Classic (v1), Campus (v7), Towers, Transit, and Orbits. Each variant renders its own <OfficeVersionPicker />. */
export function OfficeSwitch(props: OfficeProps) {
  const [version] = useOfficeVersion();
  if (version === "towers" || version === "transit" || version === "orbits") {
    return <OfficeCreative {...props} style={version} />;
  }
  return version === "v7" ? <Office7 {...props} /> : <Office {...props} />;
}
