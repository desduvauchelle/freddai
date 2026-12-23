import { RiveFile } from "@rive-app/react-canvas";

/**
 * One decoded .riv shared by every mascot instance for the life of the page. Without it each remount (closing a sheet,
 * switching thread) re-fetches and re-parses the file (~170 ms at 4x CPU); with it only the artboard is instantiated.
 * The single reference is intentionally never released.
 */
let file: RiveFile | null = null;
let loading: Promise<RiveFile | null> | null = null;

export const loadedMascotFile = () => file;

export function loadMascotFile(src: string): Promise<RiveFile | null> {
  if (file) return Promise.resolve(file);
  loading ??= new Promise<RiveFile | null>(resolve => {
    const next = new RiveFile({ src, onLoad: () => { file = next; resolve(next); }, onLoadError: () => { loading = null; resolve(null); } });
    void next.init().catch(() => { loading = null; resolve(null); });
  });
  return loading;
}
export const __resetMascotFile = () => { file = null; loading = null; };
