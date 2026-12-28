import { createRoutesFromElements, type RouteObject } from 'react-router-dom';
import { organizationRoutes } from '../src/pages/SettingsOrganizationPage.js';

/** `createRoutesFromElements` numbers ids from "0", which would collide with the harness's own routes. */
const prefixed = (route: RouteObject): RouteObject =>
    ({
        ...route,
        id: `organization-${route.id}`,
        ...(route.children ? { children: route.children.map(prefixed) } : {}),
    }) as RouteObject;

/** `/settings/organization` and its four tabs as a route object, for `inSettings(...)`. */
export const organizationRoute: RouteObject = prefixed(createRoutesFromElements(organizationRoutes)[0]!);
