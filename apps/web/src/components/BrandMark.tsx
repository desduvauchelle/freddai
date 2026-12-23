import type { CSSProperties } from "react";
import {
  SHOW_THIRD_PARTY_LOGOS,
  THIRD_PARTY_MARKS,
  type Surface,
  type ThirdPartyBrand,
} from "@/lib/third-party-logos";

/**
 * Renders an official, unaltered third-party mark through <img> with a fixed
 * height and auto width (see .brandmark in landing.css), or the plain product
 * name when SHOW_THIRD_PARTY_LOGOS is false. Never place inside a rotated card.
 */
export function BrandMark({
  brand,
  surface = "light",
  height = 28,
  lazy = false,
}: {
  brand: ThirdPartyBrand;
  surface?: Surface;
  height?: number;
  lazy?: boolean;
}) {
  const mark = THIRD_PARTY_MARKS[brand];
  if (!SHOW_THIRD_PARTY_LOGOS) {
    return <span className="brandname">{mark.name}</span>;
  }
  return (
    <img
      className="brandmark"
      style={mark.ink !== 1 ? ({ "--ink": mark.ink } as CSSProperties) : undefined}
      src={surface === "dark" ? mark.dark : mark.light}
      alt={mark.name}
      width={Math.round(height * mark.ink * mark.ratio)}
      height={Math.round(height * mark.ink)}
      {...(lazy ? { loading: "lazy" as const } : {})}
    />
  );
}
