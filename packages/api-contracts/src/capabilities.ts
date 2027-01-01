export type BackendCapability =
  | 'social:read'
  | 'post:create'
  | 'post:update'
  | 'post:delete'
  | 'post:engage'
  | 'attachment:upload'
  | 'profile:update'
  | 'profile:manage'
  | 'profile:customize'
  | 'social:follow'
  | 'social:block'
  | 'social:mute'
  | 'saved:manage'
  | 'ads:fill'
  | 'ads:report'
  | 'module:install'
  | 'module:admin'
  | 'notifications:manage'
  | 'report:create'
  | 'moderation:report'
  | 'moderation:block'
  | 'atproto:connect'
  | 'atproto:publish'
  | 'atproto:import'
  | 'admin:moderation'
  | 'admin:ops'
  | 'verification:review'
  | 'nodus:backup'
  | 'moduleReviews'
  | 'productPage'
  | 'moliboo:bonding'
  | 'family-centre:manage'
  | 'imports:manage'
  | 'wants:manage'
  | 'things:manage'
  | 'locked-spaces:manage'

export const PREVIEW_ACTOR_CAPABILITIES: BackendCapability[] = [
  'social:read',
  'post:create',
  'post:update',
  'post:delete',
  'post:engage',
  'attachment:upload',
  'profile:update',
  'profile:manage',
  'profile:customize',
  'social:follow',
  'social:block',
  'social:mute',
  'saved:manage',
  'ads:fill',
  'ads:report',
  'module:install',
  'notifications:manage',
  'report:create',
  'moderation:report',
  'moderation:block',
  'atproto:connect',
  'atproto:publish',
  'atproto:import',
  'nodus:backup',
  'moduleReviews',
  'productPage',
  'moliboo:bonding',
  'family-centre:manage',
  'imports:manage',
  'wants:manage',
  'things:manage',
  'locked-spaces:manage',
]

export const STANDARD_SESSION_CAPABILITIES = PREVIEW_ACTOR_CAPABILITIES

export const ADMIN_SESSION_CAPABILITIES: BackendCapability[] = ['admin:moderation', 'admin:ops', 'module:admin']
