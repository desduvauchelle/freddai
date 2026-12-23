import { fireEvent, screen, waitFor, within } from '@testing-library/react';

/**
 * The thread row for `title` on the Studio Home (project cards, Overview, or the Pinned & running radar).
 * Replaces the removed sidebar `within(screen.getByLabelText('Thread list'))` lookups. A thread can appear in
 * several places at once (its project card and the radar); the first match in document order is returned.
 */
export async function homeThreadButton(title: string): Promise<HTMLElement> {
  const home = await screen.findByRole('region', { name: 'Home', hidden: true });
  return waitFor(() => {
    const hits = [...home.querySelectorAll<HTMLElement>('.studio-row-open, .home-recent-open')].filter(b => within(b).queryByText(title));
    if (!hits.length) throw new Error(`No Home thread row titled "${title}"`);
    return hits[0];
  });
}

/** Opens a thread the way a user does from Home: click its row. Returns the clicked row. */
export async function openThreadFromHome(title: string): Promise<HTMLElement> {
  const row = await homeThreadButton(title);
  fireEvent.click(row);
  return row;
}
