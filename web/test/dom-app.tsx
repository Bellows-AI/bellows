import { render } from '@testing-library/react';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';
import { App, appRoutes } from '../src/App.js';
import { ThemeProvider } from '../src/theme.js';
import { acceptJsdomSignals } from './dom.js';

/**
 * The whole app under the DOM harness. Only the suites that cover routing and the shell import it:
 * it reaches every page, so a suite that does is selected by a change to any of them. A page's
 * own suite mounts that page with `renderPage` from `dom.tsx`.
 */

/** Mounts the app's own route table at `path` under a memory data router. */
export function renderApp(path: string) {
    acceptJsdomSignals();
    const router = createMemoryRouter([{ element: <App />, children: appRoutes }], { initialEntries: [path] });
    const view = render(
        <ThemeProvider>
            <RouterProvider router={router} />
        </ThemeProvider>
    );
    return { ...view, router };
}
