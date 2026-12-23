export function createAtmosphere(): {
  displayField(container: HTMLElement, state: 'idle' | 'review'): void;
  drain(): void;
  dispose(): void;
};
