import { type RouteContext, notFound } from '../../core/index.js';
import { getWorkOSStore } from '../store.js';
import { formatAuthorizedApplication, formatPipeConnection } from '../helpers.js';

export function userFeatureRoutes(ctx: RouteContext): void {
  const { app, store } = ctx;
  const ws = getWorkOSStore(store);

  app.get('/user_management/users/:user_id/authorized_applications', (c) => {
    const user = ws.users.get(c.req.param('user_id'));
    if (!user) throw notFound('User', c.req.param('user_id'));

    const organizationId = c.req.query('organization_id');
    if (organizationId && !ws.organizations.get(organizationId)) throw notFound('Organization', organizationId);

    let apps = ws.authorizedApplications.findBy('user_id', user.id);
    if (organizationId) apps = apps.filter((a) => a.organization_id === organizationId);
    return c.json({
      object: 'list',
      data: apps.map(formatAuthorizedApplication),
      list_metadata: { before: null, after: null },
    });
  });

  app.delete('/user_management/users/:user_id/authorized_applications/:application_id', (c) => {
    const user = ws.users.get(c.req.param('user_id'));
    if (!user) throw notFound('User', c.req.param('user_id'));

    const appItem = ws.authorizedApplications.get(c.req.param('application_id'));
    // Production names the pair it looked up, not a single id
    // (api application-consents/authorized-applications.controller.ts).
    if (!appItem || appItem.user_id !== user.id) {
      throw notFound(
        'Authorized Application',
        `(user: ${c.req.param('user_id')}, application: ${c.req.param('application_id')})`,
      );
    }

    ws.authorizedApplications.delete(appItem.id);
    return c.body(null, 204);
  });

  app.get('/user_management/users/:user_id/data_providers', (c) => {
    const user = ws.users.get(c.req.param('user_id'));
    if (!user) throw notFound('User', c.req.param('user_id'));

    const pipes = ws.pipeConnections.findBy('user_id', user.id);
    return c.json({
      object: 'list',
      data: pipes.map(formatPipeConnection),
      list_metadata: { before: null, after: null },
    });
  });
}
