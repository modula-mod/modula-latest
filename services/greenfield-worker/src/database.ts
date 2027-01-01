import {Kysely, PostgresDialect, type Generated} from 'kysely'
import pg from 'pg'

export type BackgroundJobStatus = 'QUEUED' | 'LEASED' | 'RUNNING' | 'RETRYING' | 'SUCCEEDED' | 'FAILED' | 'CANCELLED' | 'DEAD_LETTER'
export type BackgroundJobOwnerType = 'platform' | 'account' | 'organisation' | 'product' | 'installation'
export type BackgroundJobDispatchMode = 'GREENFIELD_WORKER' | 'SERVICE_PULL'
export type EventProducerKind = 'platform' | 'product' | 'service' | 'connector' | 'user'
export type MailJobStatus = 'queued' | 'sending' | 'sent' | 'failed' | 'retrying' | 'dead-letter'
export type MailFailureCategory = 'temporary' | 'permanent' | 'authentication' | 'rate-limit' | 'DNS' | 'TLS' | 'invalid-recipient'
export type MailIdentityState = 'pending' | 'queued' | 'provisioning' | 'active' | 'suspended' | 'released' | 'failed' | 'adoption_required'
export type MailIdentityRequestType = 'provision' | 'adopt' | 'suspend' | 'resume' | 'forward' | 'release'
export type MailIdentityRequestState = 'queued' | 'leased' | 'completed' | 'failed' | 'cancelled'
export type MailboxCredentialKind = 'imap_smtp_password'
export type EventVisibility = 'public' | 'account' | 'actor' | 'internal' | 'restricted'
export type EventDataClassification = 'public' | 'internal' | 'private' | 'sensitive' | 'restricted'
export type NotificationCategory = 'social' | 'module' | 'AI' | 'connector' | 'automation' | 'security' | 'system' | 'DIMON' | 'marketplace'
export type NotificationChannel = 'in-app' | 'email' | 'web-push'
export type NotificationFrequency = 'immediate' | 'hourly' | 'daily' | 'weekly' | 'manual'
export type GreenfieldEventDeliveryTargetType =
  | 'notification'
  | 'search-index'
  | 'ai-index'
  | 'analytics'
  | 'automation'
  | 'dimon-anchor'
  | 'connector-sync'
  | 'background-job'
  | 'internal-subscriber'
export type GreenfieldEventDeliveryStatus =
  | 'pending'
  | 'leased'
  | 'processing'
  | 'completed'
  | 'retrying'
  | 'dead_lettered'
  | 'cancelled'
export type GreenfieldSearchEntityType = 'post' | 'profile' | 'module' | 'module-release' | 'note' | 'vault-folder' | 'module-record'
export type GreenfieldSearchVisibility = 'public' | 'followers' | 'private' | 'account' | 'system'
export type GreenfieldSearchDocumentStatus = 'active' | 'deleted' | 'hidden' | 'quarantined' | 'unavailable'
export type GreenfieldSearchReindexMode = 'single-entity' | 'entity-type' | 'account-scope' | 'full-index'
export type GreenfieldSearchReindexState = 'queued' | 'running' | 'completed' | 'cancelled' | 'failed'
export type AtprotoConnectionStatus = 'pending' | 'connected' | 'refreshRequired' | 'revoked' | 'disconnected' | 'error'
export type AtprotoPublicationStatus =
  | 'pending'
  | 'publishing'
  | 'published'
  | 'updating'
  | 'deleting'
  | 'deleted'
  | 'failed'
  | 'revoked'

export interface Database {
  attachments: {
    attachment_id: string
    owner_account_id: string
    kind: string
    mime_type: string
    original_filename: string
    byte_size: string
    checksum: string | null
    storage_key: string | null
    storage_provider: string
    status: 'created' | 'uploading' | 'uploaded' | 'processing' | 'ready' | 'failed' | 'expired' | 'rejected'
    width: number | null
    height: number | null
    duration_seconds: number | null
    page_count: number | null
    thumbnail_key: string | null
    preview_key: string | null
    metadata: unknown
    attached_at: Date | null
    created_at: Date
    updated_at: Date
  }
  attachment_upload_sessions: {
    upload_id: string
    attachment_id: string
    owner_account_id: string
    expected_byte_size: string
    expected_mime_type: string
    expected_checksum: string | null
    state: 'created' | 'uploading' | 'completed' | 'failed' | 'expired'
    expires_at: Date
    completed_at: Date | null
    created_at: Date
    updated_at: Date
  }
  // Minimal projection of greenfield_sessions for the session expiry sweep
  // (src/sessions/expiry.ts). The full row shape lives in the API's
  // services/greenfield-api/src/database/types.ts.
  greenfield_sessions: {
    session_id: string
    status: 'active' | 'revoked' | 'expired'
    expires_at: Date
  }
  greenfield_worker_heartbeats: {
    worker_id: string
    release_sha: string | null
    started_at: Date
    last_seen_at: Date
  }
  // P13 (migration 149): scheduled posts + edit history. The full row
  // shapes live in the API's services/greenfield-api/src/database/types.ts.
  greenfield_scheduled_posts: {
    scheduled_post_id: string
    owner_actor_id: string
    idempotency_key: string | null
    text: string
    // A-S1 (migration 196): long-form shape + the stored article payload.
    kind: 'text' | 'long' | 'article'
    article: unknown
    feed: 'following' | 'forYou' | 'modules'
    audience: 'public' | 'followers' | 'private'
    reply_permission: 'everyone' | 'followers' | 'mentioned' | 'none'
    disclosure_ai_made: boolean
    disclosure_paid_partnership: boolean
    publish_to_atproto: boolean
    state: 'pending' | 'publishing' | 'sent' | 'failed' | 'cancelled'
    publish_at: Date
    published_post_id: string | null
    failure_reason: string | null
    attempts: number
    background_job_id: string | null
    created_at: Date
    updated_at: Date
    version: number
  }
  greenfield_scheduled_post_content: {
    scheduled_post_id: string
    attachment_id: string
    content_type: 'image' | 'video' | 'audio' | 'pdf' | 'document'
    caption: string | null
    position: number
    created_at: Date
  }
  // A-S1 (migration 196): the worker inserts the article row when a
  // scheduled article fires. The full row shape lives in the API's
  // services/greenfield-api/src/database/types.ts.
  greenfield_post_articles: {
    post_id: string
    title: string
    subtitle: string | null
    header_image_attachment_id: string | null
    body: unknown
    body_text: string
    reading_time_minutes: number
    word_count: number
    version: number
    created_at: Date
    updated_at: Date
  }
  // Drafts Sync (migration 173): minimal projections for the draft
  // retention sweep (src/drafts/sweep.ts). The full row shapes live in
  // the API's services/greenfield-api/src/database/types.ts.
  greenfield_post_drafts: {
    draft_id: string
    state: 'editing' | 'published'
    updated_at: Date
    deleted_at: Date | null
  }
  greenfield_post_draft_content: {
    draft_id: string
    attachment_id: string
  }
  greenfield_inmail_drafts: {
    draft_id: string
    state: 'editing' | 'sent'
    updated_at: Date
    deleted_at: Date | null
  }
  greenfield_inmail_draft_attachments: {
    draft_id: string
    attachment_id: string
  }
  greenfield_story_drafts: {
    draft_id: string
    state: 'editing' | 'published'
    updated_at: Date
    deleted_at: Date | null
  }
  greenfield_goals: {
    goal_id: string
    deleted_at: Date | null
  }
  greenfield_thoughts: {
    thought_id: string
    expires_at: Date
    deleted_at: Date | null
  }
  greenfield_post_edits: {
    edit_id: string
    post_id: string
    editor_actor_id: string
    previous_text: string
    new_text: string
    edit_number: number
    created_at: Date
  }
  background_jobs: {
    id: string
    job_type: string
    payload: unknown
    status: BackgroundJobStatus
    priority: number
    available_at: Date
    lease_owner: string | null
    lease_expires_at: Date | null
    attempt_count: number
    maximum_attempts: number
    last_error: string | null
    created_at: Date
    updated_at: Date
    completed_at: Date | null
    owner_type: Generated<BackgroundJobOwnerType>
    owner_id: Generated<string>
    owner_account_id: Generated<string | null>
    product_id: Generated<string | null>
    installation_id: Generated<string | null>
    release_id: Generated<string | null>
    action: string
    service_id: Generated<string>
    dispatch_mode: Generated<BackgroundJobDispatchMode>
    timeout_ms: Generated<number>
    idempotency_key: Generated<string | null>
    trace_id: string
    started_at: Generated<Date | null>
    finished_at: Generated<Date | null>
    result_reference: Generated<string | null>
    error_class: Generated<string | null>
    error_code: Generated<string | null>
  }
  job_failures: {
    id: string
    job_id: string
    job_type: string
    payload: unknown
    error_code: string
    error_message: string
    permanent: boolean
    payload_fingerprint: string
    error_class: string | null
    created_at: Date
  }
  greenfield_mail_jobs: {
    mail_job_id: string
    template_id: string
    recipient_account_id: string | null
    recipient_address: string
    recipient_hash: string
    recipient_domain: string
    recipient_safe: string
    locale: string
    variables: unknown
    subject: string
    text_body: string
    html_body: string
    status: MailJobStatus
    attempt_count: number
    maximum_attempts: number
    provider_message_id: string | null
    failure_category: MailFailureCategory | null
    failure_message: string | null
    correlation_id: string | null
    sender_account_id: Generated<string | null>
    sender_mail_identity_id: Generated<string | null>
    inmail_conversation_id: Generated<string | null>
    inmail_message_id: Generated<string | null>
    available_at: Date
    queued_at: Date
    sending_at: Date | null
    sent_at: Date | null
    failed_at: Date | null
    dead_lettered_at: Date | null
    created_at: Date
    updated_at: Date
  }
  greenfield_news_items: {
    news_item_id: string
    source_id: string
    guid: string
    title: string
    description: string
    url: string
    image_url: string | null
    published_at: Date
    fetched_at: Date
    created_at: Date
    updated_at: Date
  }
  greenfield_post_shares: {
    share_id: string
    actor_id: string
    post_id: string
    channel: 'copy-link' | 'native' | 'direct' | 'external'
    idempotency_key: string | null
    created_at: Date
  }
  greenfield_reserved_identifiers: {
    identifier: string
    registry_version: string
    applies_to: string[]
    reason: string
    created_at: Date
  }
  greenfield_mail_identities: {
    mail_identity_id: string
    account_id: string
    contact_identity_id: string | null
    local_part: string
    domain: string
    address: string
    state: MailIdentityState
    provider: string | null
    provider_reference: string | null
    forwarding_enabled: boolean
    forwarding_destination: string | null
    forwarding_destination_hash: string | null
    keep_local_copy: boolean
    quota_bytes: number | null
    storage_used_bytes: number | null
    retry_count: number
    last_error_code: string | null
    last_error_message: string | null
    adopted_at: Date | null
    provisioned_at: Date | null
    activated_at: Date | null
    suspended_at: Date | null
    resumed_at: Date | null
    released_at: Date | null
    failed_at: Date | null
    created_at: Date
    updated_at: Date
  }
  greenfield_mail_identity_requests: {
    request_id: string
    mail_identity_id: string
    account_id: string
    request_type: MailIdentityRequestType
    state: MailIdentityRequestState
    idempotency_key: string
    provider: string
    payload: unknown
    requested_by_account_id: string | null
    service_actor: string | null
    operator_intent: boolean
    attempt_count: number
    maximum_attempts: number
    last_error_code: string | null
    last_error_message: string | null
    created_at: Date
    updated_at: Date
    completed_at: Date | null
    failed_at: Date | null
  }
  greenfield_mailbox_credentials: {
    credential_id: string
    mail_identity_id: string
    account_id: string
    credential_kind: MailboxCredentialKind
    secret_hash: string
    encrypted_secret: Buffer | null
    encryption_key_version: string | null
    created_at: Date
    rotated_at: Date | null
    revoked_at: Date | null
  }

  greenfield_mail_messages: {
    message_id: string
    mail_identity_id: string
    direction: 'inbound' | 'outbound'
    rfc822_message_id: string | null
    in_reply_to: string | null
    references_header: string | null
    thread_root_message_id: string | null
    from_address: string
    from_display_name: string | null
    to_addresses: Generated<string[]>
    cc_addresses: Generated<string[]>
    subject_raw: string | null
    text_body_full: string | null
    html_body_sanitized: string | null
    has_attachments: Generated<boolean>
    imap_uidvalidity: number | null
    imap_uid: number | null
    imap_folder: Generated<string>
    received_at: Date | null
    created_at: Generated<Date>
  }
  greenfield_mail_sync_state: {
    mail_identity_id: string
    uidvalidity: number | null
    last_uid: number | null
    last_polled_at: Date | null
    last_success_at: Date | null
    consecutive_failures: Generated<number>
    last_error_code: string | null
    last_error_message: string | null
    updated_at: Generated<Date>
  }
  e2ee_envelopes: {
    envelope_id: string
    conversation_id: string
    sender_actor_id: string
    recipient_actor_id: string
    sender_device_id: string
    content_type: string
    ciphertext: string
    ephemeral_public: string | null
    target_envelope_id: string | null
    disappearing_seconds: number | null
    created_at: Date
    delivered_at: Date | null
    read_at: Date | null
    expires_at: Date | null
  }
  greenfield_conversations: {
    conversation_id: string
    kind: 'direct' | 'inmail' | 'group' | 'call_room' | 'tempo'
    subject: string | null
    title: string | null
    description: string | null
    direct_key: string | null
    created_by_actor_id: string
    created_at: Date
    updated_at: Date
    last_message_at: Date
    disappearing_ttl_seconds: Generated<number | null>
    theme: Generated<string | null>
    tempo_expires_at: Generated<Date | null>
    tempo_warning_sent_at: Generated<Date | null>
    tempo_keep_requested_by_actor_id: Generated<string | null>
    tempo_keep_requested_at: Generated<Date | null>
  }
  greenfield_conversation_members: {
    conversation_id: string
    actor_id: string
    state: 'active' | 'pending' | 'declined' | 'left' | 'removed'
    last_read_at: Date | null
    joined_at: Date
    updated_at: Date
    muted_until: Date | null
    archived_at: Date | null
    typing_at: Date | null
    role: Generated<'owner' | 'admin' | 'member'>
    added_by_actor_id: Generated<string | null>
    marked_unread_at: Generated<Date | null>
    pinned_at: Generated<Date | null>
    notify_level: Generated<'all' | 'mentions' | 'none'>
    inmail_folder: Generated<string>
    inmail_category: Generated<'primary' | 'social' | 'promotions' | 'updates' | 'forums' | null>
    inmail_important: Generated<boolean>
    inmail_trashed_at: Generated<Date | null>
  }
  greenfield_conversation_messages: {
    message_id: string
    conversation_id: string
    sender_actor_id: string | null
    sender_mail_address: Generated<string | null>
    send_status: Generated<'queued' | 'sending' | 'sent' | 'failed' | null>
    send_error: Generated<string | null>
    subject: string | null
    body: string
    created_at: Date
    reply_to_message_id: string | null
    edited_at: Date | null
    deleted_at: Date | null
    message_kind: Generated<'text' | 'voice' | 'media'>
    client_message_id: Generated<string | null>
    forwarded_from_message_id: Generated<string | null>
    forwarded_from_actor_id: Generated<string | null>
    forwarded_from_sent_at: Generated<Date | null>
    expires_at: Generated<Date | null>
  }
  greenfield_message_attachments: {
    message_id: string
    attachment_id: string
    position: number
    duration_ms: number | null
    waveform: unknown | null
    created_at: Date
  }
  greenfield_mail_identity_events: {
    event_id: string
    mail_identity_id: string | null
    account_id: string | null
    event_type: string
    actor_account_id: string | null
    service_actor: string | null
    metadata: unknown
    created_at: Date
  }
  outbox_events: {
    id: string
    event_type: string
    aggregate_type: string
    aggregate_id: string
    payload: unknown
    created_at: Date
    published_at: Date | null
    attempt_count: number
    last_error: string | null
  }
  greenfield_domain_events: {
    event_id: string
    event_type: string
    event_version: string
    aggregate_type: string
    aggregate_id: string
    aggregate_version: number | null
    account_id: string | null
    actor_id: string | null
    producer_kind: EventProducerKind
    producer_id: string
    product_id: string | null
    installation_id: string | null
    release_id: string | null
    trace_id: string
    request_id: string
    correlation_id: string
    causation_id: string | null
    idempotency_key: string | null
    visibility: EventVisibility
    classification: EventDataClassification
    payload: unknown
    metadata: unknown
    occurred_at: Date
    recorded_at: Date
  }
  greenfield_event_subscriptions: {
    subscription_id: string
    event_type: string
    subscriber_id: string
    target_type: GreenfieldEventDeliveryTargetType
    target_key: string
    filters: unknown
    enabled: boolean
    permitted_visibility: EventVisibility[]
    permitted_classifications: EventDataClassification[]
    subscriber_timeout_ms: number
    max_concurrency: number
    created_at: Date
    updated_at: Date
  }
  greenfield_event_deliveries: {
    delivery_id: string
    event_id: string
    subscriber_id: string
    target_type: GreenfieldEventDeliveryTargetType
    target_key: string
    status: GreenfieldEventDeliveryStatus
    payload: unknown
    available_at: Date
    lease_owner: string | null
    lease_expires_at: Date | null
    attempt_count: number
    maximum_attempts: number
    failure_code: string | null
    failure_message: string | null
    delivered_at: Date | null
    created_at: Date
    updated_at: Date
  }
  greenfield_event_inbox: {
    subscriber_id: string
    event_id: string
    processing_state: 'received' | 'processing' | 'completed' | 'failed' | 'skipped'
    first_received_at: Date
    last_attempted_at: Date | null
    completed_at: Date | null
    attempt_count: number
    failure_code: string | null
  }
  notifications: {
    id: string
    recipient_actor_id: string
    actor_id: string | null
    type: 'follow' | 'like' | 'repost' | 'reply' | 'mention' | 'module_event' | 'admin_announcement' | 'live' | 'channel'
    category: NotificationCategory
    channels: unknown
    dedupe_key: string | null
    aggregate_count: number
    aggregate_window_started_at: Date | null
    last_aggregated_at: Date | null
    resource_type: string | null
    resource_id: string | null
    body: string
    title: string | null
    deep_link: string | null
    read_at: Date | null
    created_at: Date
    updated_at: Date
    deleted_at: Date | null
    version: number
    priority_tier: 'always_interrupt' | 'interrupt' | 'standard' | 'digest' | 'held' | null
    priority_reason: string | null
    priority_scope: string | null
    digest_due_at: Date | null
    digest_bundled_at: Date | null
  }
  greenfield_reactions: {
    reaction_id: string
    actor_id: string
    post_id: string
    reaction_type: 'like' | 'love' | 'laugh' | 'fire' | 'celebrate' | 'insightful' | 'support' | 'curious'
    created_at: Date
    updated_at: Date
  }
  push_device_tokens: {
    id: string
    account_id: string
    actor_id: string
    token: string
    platform: 'ios'
    environment: 'development' | 'production'
    bundle_id: string
    app_version: string | null
    device_name: string | null
    locale: string | null
    timezone: string | null
    created_at: Date
    updated_at: Date
    last_seen_at: Date
    disabled_at: Date | null
    disabled_reason: string | null
  }
  push_notification_preferences: {
    actor_id: string
    push_enabled: boolean
    likes_enabled: boolean
    comments_enabled: boolean
    replies_enabled: boolean
    mentions_enabled: boolean
    follows_enabled: boolean
    messages_enabled: boolean
    stories_enabled: boolean
    moliboo_care_enabled: boolean
    gubic_invites_enabled: boolean
    live_enabled: boolean
    quiet_hours_enabled: boolean
    quiet_hours_start: string
    quiet_hours_end: string
    quiet_hours_manual_active: boolean
    quiet_hours_manual_until: Date | null
    timezone: string
    version: number
    created_at: Date
    updated_at: Date
  }
  greenfield_calls: {
    call_id: string
    conversation_id: string
    initiator_actor_id: string
    recipient_actor_id: string
    media_kind: 'audio' | 'video'
    state: string
    revision: number
    ring_deadline_at: Date
  }
  greenfield_call_push_tokens: {
    registration_id: string
    actor_id: string
    token_ciphertext: Buffer
    key_version: number
    environment: 'development' | 'production'
    topic: string
    updated_at: Date
    disabled_at: Date | null
    disabled_reason: string | null
  }
  greenfield_call_device_invitations: {
    invitation_id: string
    call_id: string
    actor_id: string
    registration_id: string
    status: 'queued' | 'sending' | 'sent' | 'failed' | 'cancelled' | 'expired'
    attempts: number
    next_attempt_at: Date
    deadline_at: Date
    leased_until: Date | null
    apns_id: string | null
    last_error: string | null
    created_at: Date
    updated_at: Date
  }
  push_deliveries: {
    id: string
    recipient_actor_id: string
    notification_id: string | null
    category: string
    actor_id: string | null
    title: string | null
    body: string
    deep_link: string | null
    thread_id: string | null
    data: unknown
    admin_send_id: string | null
    status: 'queued' | 'sending' | 'sent' | 'suppressed' | 'failed' | 'dead_letter'
    attempts: number
    next_attempt_at: Date
    lease_expires_at: Date | null
    last_error: string | null
    sent_count: number
    created_at: Date
    updated_at: Date
  }
  web_push_subscriptions: {
    id: string
    account_id: string
    actor_id: string
    endpoint: string
    p256dh: string
    auth: string
    user_agent: string | null
    created_at: Date
    updated_at: Date
    last_used_at: Date | null
    disabled_at: Date | null
    disabled_reason: string | null
  }
  push_admin_sends: {
    id: string
    sender_actor_id: string
    sender_account_id: string
    sender_handle: string
    title: string
    body: string
    deep_link: string | null
    audience_type: 'all' | 'accounts'
    audience: unknown
    audience_count: number
    enqueued_count: number
    skipped_count: number
    content_hash: string
    created_at: Date
  }
  notification_rules: {
    key: string
    name: string
    description: string
    enabled: boolean
    config: unknown
    created_at: Date
    updated_at: Date
  }
  notification_rule_fires: {
    id: string
    rule_key: string
    account_id: string
    actor_id: string
    channel: 'web' | 'apns' | 'both'
    title: string
    body: string
    deep_link: string | null
    delivery_id: string
    fired_at: Date
    created_at: Date
  }
  notification_preferences: {
    id: string
    actor_id: string
    follow_enabled: boolean
    like_enabled: boolean
    reaction_enabled: boolean
    repost_enabled: boolean
    quote_enabled: boolean
    reply_enabled: boolean
    comment_enabled: boolean
    mention_enabled: boolean
    module_event_enabled: boolean
    extension_enabled: boolean
    admin_announcement_enabled: boolean
    live_enabled: boolean
    in_app_enabled: boolean
    email_enabled: boolean
    web_push_enabled: boolean
    frequency: NotificationFrequency
    digest_mode: boolean
    quiet_hours: unknown
    channel_preferences: unknown
    category_preferences: unknown
    module_preferences: unknown
    connector_failure_enabled: boolean
    ai_completion_enabled: boolean
    automation_failure_enabled: boolean
    dimon_transaction_confirmation_enabled: boolean
    bundle_style: 'individual' | 'focus' | 'digest'
    created_at: Date
    updated_at: Date
    version: number
  }
  blocks: {
    id: string
    blocker_actor_id: string
    blocked_actor_id: string
    created_at: Date
    updated_at: Date
    deleted_at: Date | null
    version: number
  }
  follows: {
    id: string
    follower_actor_id: string
    followed_actor_id: string
    created_at: Date
    updated_at: Date
    deleted_at: Date | null
    version: number
  }
  mutes: {
    id: string
    muter_actor_id: string
    muted_actor_id: string
    created_at: Date
    updated_at: Date
    deleted_at: Date | null
    version: number
  }
  greenfield_broadcast_channels: {
    channel_id: string
    owner_actor_id: string
    owner_account_id: string
    title: string
    description: string
    icon: string | null
    created_at: Date
    updated_at: Date
    deleted_at: Date | null
    version: number
  }
  greenfield_broadcast_channel_follows: {
    channel_id: string
    actor_id: string
    account_id: string
    created_at: Date
    notification_level: 'all' | 'highlights' | 'none'
    muted: boolean
  }
  greenfield_broadcast_channel_messages: {
    message_id: string
    channel_id: string
    author_actor_id: string
    kind: 'text' | 'photo' | 'video' | 'voice'
    text: string | null
    media_url: string | null
    media_kind: 'photo' | 'video' | 'voice' | null
    media_mime_type: string | null
    media_duration_seconds: number | null
    pinned_at: Date | null
    created_at: Date
    updated_at: Date
    deleted_at: Date | null
    version: number
  }
  greenfield_broadcast_channel_polls: {
    poll_id: string
    message_id: string
    creator_actor_id: string
    question: string | null
    closes_at: Date
    allow_vote_changes: boolean
    results_visibility: 'always' | 'afterVote' | 'afterClose'
    status: 'open' | 'cancelled'
    created_at: Date
    updated_at: Date
    deleted_at: Date | null
    version: number
  }
  live_streams: {
    id: string
    host_actor_id: string
    title: string
    status: 'scheduled' | 'live' | 'ended' | 'cancelled'
    audience: 'public'
    scheduled_for: Date | null
    started_at: Date | null
    ended_at: Date | null
    viewer_count: number
    peak_viewers: number
    chat_mode: 'open' | 'slow' | 'followers' | 'off'
    recording_url: string | null
    replay_reel_id: string | null
    created_at: Date
    updated_at: Date
  }
  live_stream_viewers: {
    stream_id: string
    actor_id: string
    joined_at: Date
    last_heartbeat_at: Date
  }
  atproto_connections: {
    id: string
    actor_id: string
    did: string
    handle: string
    pds_url: string
    status: AtprotoConnectionStatus
    granted_scopes: string[]
    connected_at: Date | null
    refreshed_at: Date | null
    disconnected_at: Date | null
    last_error_code: string | null
    created_at: Date
    updated_at: Date
    deleted_at: Date | null
    version: number
  }
  atproto_oauth_sessions: {
    id: string
    connection_id: string
    encrypted_session: Buffer
    encryption_key_version: number
    created_at: Date
    updated_at: Date
    revoked_at: Date | null
  }
  atproto_publication_preferences: {
    id: string
    actor_id: string
    enabled: boolean
    default_mode: 'modulaOnly' | 'askEveryTime' | 'crossPostPublic'
    publish_profile_extension: boolean
    publish_module_metadata: boolean
    created_at: Date
    updated_at: Date
    version: number
  }
  atproto_publications: {
    id: string
    connection_id: string
    local_record_type: string
    local_record_id: string
    collection: string
    rkey: string | null
    at_uri: string | null
    cid: string | null
    status: AtprotoPublicationStatus
    attempt_count: number
    published_at: Date | null
    deleted_at: Date | null
    last_error_code: string | null
    next_retry_at: Date | null
    created_at: Date
    updated_at: Date
    version: number
  }
  atproto_records: {
    did: string
    collection: string
    rkey: string
    uri: string
    cid: string
    record_json: unknown
    indexed_at: Date
    deleted_at: Date | null
    source_cursor: string | null
    created_at: Date
    updated_at: Date
  }
  atproto_sync_checkpoints: {
    source: string
    cursor: string
    updated_at: Date
    last_success_at: Date | null
  }
  atproto_dead_letters: {
    id: string
    source: string
    payload: unknown
    error_code: string
    error_message: string
    created_at: Date
    resolved_at: Date | null
  }
  operational_controls: {
    key: string
    value: unknown
    updated_at: Date
    updated_by: string | null
  }
  posts: {
    id: string
    author_actor_id: string
    kind: 'text' | 'media' | 'link' | 'module' | 'long' | 'article'
    text: string | null
    feed: 'following' | 'forYou' | 'modules'
    audience: 'public' | 'followers' | 'private'
    reply_permission: 'everyone' | 'followers' | 'mentioned' | 'none'
    disclosure_ai_made: boolean
    disclosure_paid_partnership: boolean
    idempotency_key: string | null
    link_domain: string | null
    link_title: string | null
    link_description: string | null
    link_image: string | null
    module_name: string | null
    module_action_label: string | null
    module_status: string | null
    glow_colour: string | null
    like_count: number
    reaction_count: number
    quote_count: number
    reply_count: number
    repost_count: number
    search_vector: unknown
    community_id: string | null
    community_moderation_state: 'visible' | 'hidden' | 'removed' | null
    community_featured_at: Date | null
    edited_at: Date | null
    edit_count: number
    created_at: Date
    updated_at: Date
    deleted_at: Date | null
    version: number
  }
  post_content: {
    content_id: string
    post_id: string
    content_type: 'image' | 'video' | 'audio' | 'pdf' | 'document'
    attachment_id: string
    sort_order: number
    caption: string | null
    created_at: Date
  }
  post_saves: {
    id: string
    actor_id: string
    post_id: string
    created_at: Date
    updated_at: Date
    deleted_at: Date | null
    version: number
  }
  post_media: {
    id: string
    post_id: string
    kind: 'image'
    url: string | null
    title: string | null
    colour: string | null
    aspect_ratio: string | null
    alt_text: string | null
    sort_order: number
    created_at: Date
    updated_at: Date
    deleted_at: Date | null
    version: number
  }
  trending_topics: {
    id: string
    label: string
    post_count: number
    score: number
    rank_basis: 'engagement' | 'views'
    created_at: Date
    updated_at: Date
    deleted_at: Date | null
  }
  profiles: {
    id: string
    actor_id: string
    handle: string
    display_name: string
    kind: string
    bio: string
    avatar_url: string | null
    cover_url: string | null
    cover_colour: string | null
    pronouns: string | null
    location_label: string | null
    location_visibility: string | null
    website_label: string | null
    website_url: string | null
    website_domain: string | null
    website_visibility: string | null
    focus_status_id: string
    focus_status_label: string
    focus_status_message: string
    focus_status_updated_at: Date
    visibility: 'public' | 'followers' | 'teams' | 'private'
    module_count: number
    featured_module_ids: string[]
    identity_claims: unknown
    joined_at: Date
    search_vector: unknown
    created_at: Date
    updated_at: Date
    deleted_at: Date | null
    version: number
  }
  profile_links: {
    id: string
    profile_id: string
    label: string
    url: string
    domain: string
    visibility: 'public' | 'followers' | 'teams' | 'private'
    sort_order: number
    created_at: Date
    updated_at: Date
    deleted_at: Date | null
    version: number
  }
  actors: {
    id: string
    account_id: string | null
    kind: string
    created_at: Date
    updated_at: Date
    deleted_at: Date | null
  }
  search_documents: {
    document_id: string
    schema_version: '1.0.0'
    entity_type: GreenfieldSearchEntityType
    entity_id: string
    source_version: number
    account_id: string | null
    owner_id: string | null
    title: string | null
    body: string | null
    summary: string | null
    keywords: string[]
    tags: string[]
    visibility: GreenfieldSearchVisibility
    status: GreenfieldSearchDocumentStatus
    language: string | null
    metadata: unknown
    created_at: Date
    updated_at: Date
    indexed_at: Date
    search_vector: unknown
  }
  search_projection_state: {
    projector_id: string
    entity_type: GreenfieldSearchEntityType
    last_event_id: string | null
    last_processed_at: Date | null
    last_success_at: Date | null
    last_failure_at: Date | null
    last_failure_code: string | null
    processed_count: number
    failed_count: number
    lag_seconds: number
  }
  search_projection_failures: {
    failure_id: string
    projector_id: string
    event_id: string
    entity_type: GreenfieldSearchEntityType
    entity_id: string
    failure_code: string
    attempt_count: number
    first_failed_at: Date
    last_failed_at: Date
    resolved_at: Date | null
    sanitised_details: unknown
  }
  search_reindex_requests: {
    reindex_id: string
    mode: GreenfieldSearchReindexMode
    entity_type: GreenfieldSearchEntityType | null
    entity_id: string | null
    account_id: string | null
    dry_run: boolean
    reason: string
    requested_by_actor_id: string | null
    request_id: string
    correlation_id: string
    state: GreenfieldSearchReindexState
    processed_count: number
    failure_code: string | null
    cancellation_requested_at: Date | null
    created_at: Date
    updated_at: Date
    completed_at: Date | null
  }
  audit_events: {
    id: string
    audit_id: string
    event_type: string
    account_id: string | null
    actor_id: string | null
    action: string
    resource_type: string | null
    resource_id: string | null
    result: 'succeeded' | 'denied' | 'failed' | 'cancelled'
    request_id: string | null
    correlation_id: string | null
    ip_classification: 'unknown' | 'local' | 'private' | 'public' | 'trusted-proxy'
    user_agent_classification: 'unknown' | 'browser' | 'mobile' | 'service' | 'bot' | 'cli'
    metadata_schema_version: number
    metadata: unknown
    created_at: Date
  }
  greenfield_extension_installations: {
    installation_id: string
    extension_version_id: string
    account_id: string
    status: string
    config: unknown
    legacy_duplicate_allowed: Generated<boolean>
    created_at: Date
    updated_at: Date
  }
  greenfield_accounts: {
    account_id: string
    principal_id: Generated<string | null>
    principal_tombstoned_at: Generated<Date | null>
    primary_handle: string
    status: 'pendingVerification' | 'active' | 'suspended' | 'deactivated' | 'deleted'
    is_test_account: Generated<boolean>
    created_at: Date
    updated_at: Date
  }
  greenfield_extension_versions: {
    extension_version_id: string
    extension_id: string
    version: string
    manifest: unknown
    status: string
    created_at: Date
  }
  greenfield_extension_catalogue: {
    extension_id: string
    slug: string
    kind: string
    name: string
    description: string
    version: string
    publisher: string
    trust: string
    permissions: unknown
    compatibility: unknown
    manifest: unknown
    catalogue_status: string
    executable: boolean
    distribution_model: string
    entitlement_id: string | null
    created_at: Date
    updated_at: Date
  }
  greenfield_publishers: {
    publisher_id: string
    display_name: string
    website: string | null
    status: string
    trust_level: string
    created_at: Date
    updated_at: Date
    verified_at: Date | null
    suspended_at: Date | null
    revoked_at: Date | null
  }
  greenfield_module_versions: {
    module_version_id: string
    extension_version_id: string
    module_id: string
    version: string
    publisher_id: string
    manifest: unknown
    status: string
    created_at: Date
    updated_at: Date
  }
  greenfield_catalogue_delistings: {
    delisting_id: string
    extension_id: string
    reason: string
    delisted_by_account_id: string
    delisted_at: Date
    relist_reason: string | null
    relisted_by_account_id: string | null
    relisted_at: Date | null
  }
  greenfield_extension_lifecycle_events: {
    event_id: string
    account_id: string
    extension_id: string
    event: string
    from_status: string | null
    to_status: string | null
    detail: unknown
    created_at: Date
  }
  greenfield_module_install_plans: {
    plan_id: string
    account_id: string
    release_id: string
    installation_id: string | null
    requested_version: string
    resolved_dependencies: unknown
    permission_decision: unknown
    status: 'created' | 'queued' | 'claimed' | 'completed' | 'failed' | 'cancelled'
    idempotency_key: string
    created_at: Date
    updated_at: Date
  }
  greenfield_module_permission_reviews: {
    review_id: string
    installation_id: string | null
    release_id: string
    account_id: string
    granted_permissions: unknown
    denied_permissions: unknown
    high_risk_increase: boolean
    idempotency_key: string
    reviewed_at: Date
  }
  greenfield_module_releases: {
    release_id: string
    module_version_id: string
    extension_id: string
    extension_version_id: string
    module_id: string
    version: string
    publisher_id: string
    release_state: string
    source_repository: string
    source_commit: string
    manifest_path: string
    manifest_sha256: string
    release_sha256: string | null
    signature_key_id: string | null
    signature: string | null
    compatibility: unknown
    license_status: string
    trust_level: string
    published_at: Date | null
    quarantined_at: Date | null
    revoked_at: Date | null
    superseded_at: Date | null
    created_at: Date
    updated_at: Date
  }
  greenfield_module_contributions: {
    contribution_id: string
    release_id: string
    module_id: string
    contribution_type: string
    contribution_key: string
    manifest: unknown
    execution_required: boolean
    registration_status: string
    created_at: Date
    updated_at: Date
  }
  greenfield_module_views: {
    view_id: string
    release_id: string
    module_id: string
    view_key: string
    view_kind: string
    collection: string | null
    title: string
    declaration: unknown
    required_capabilities: unknown
    registration_status: string
    created_at: Date
    updated_at: Date
  }
  greenfield_module_actions: {
    action_row_id: string
    release_id: string
    module_id: string
    action_id: string
    action_kind: string
    capability: string
    declaration: unknown
    registration_status: string
    created_at: Date
    updated_at: Date
  }
  greenfield_module_record_collections: {
    collection_id: string
    release_id: string
    module_id: string
    collection: string
    schema_ref: string
    default_visibility: string
    fields: unknown
    searchable_fields: unknown
    filterable_fields: unknown
    sortable_fields: unknown
    folder_field: string | null
    reference_fields: unknown
    schema_definition: unknown
    retention_policy: string
    registration_status: string
    created_at: Date
    updated_at: Date
  }
  greenfield_module_records: {
    record_id: string
    account_id: string
    module_id: string
    installation_id: string | null
    collection: string
    schema_ref: string
    visibility: string
    data: unknown
    search_text: string
    folder_ref: string | null
    source_uri: string | null
    retained_after_uninstall: boolean
    revision: number
    created_at: Date
    updated_at: Date
    deleted_at: Date | null
  }
  greenfield_module_record_events: {
    event_id: string
    record_id: string
    account_id: string
    module_id: string
    collection: string
    operation: 'create' | 'update' | 'delete' | 'restore' | 'move' | 'purge'
    revision: number
    previous_hash: string | null
    event_hash: string
    payload_hash: string
    metadata: unknown
    created_at: Date
  }
  greenfield_module_record_versions: {
    version_id: string
    record_id: string
    account_id: string
    module_id: string
    collection: string
    revision: number
    next_revision: number
    data_snapshot: unknown
    payload_hash: string
    change_source: 'update' | 'restore' | 'import' | 'delete' | 'ai-assisted'
    metadata: unknown
    created_at: Date
  }
  greenfield_module_export_jobs: {
    export_id: string
    account_id: string
    module_id: string
    installation_id: string | null
    format: 'json' | 'markdown' | 'plain-text' | 'zip'
    state: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled'
    manifest: unknown
    record_count: number
    output_ref: string | null
    failure_code: string | null
    created_by: string | null
    created_at: Date
    updated_at: Date
    completed_at: Date | null
  }
  greenfield_module_data_retention: {
    retention_id: string
    account_id: string
    module_id: string
    installation_id: string | null
    choice: 'keepData' | 'exportThenDelete' | 'deleteData'
    record_count: number
    export_id: string | null
    completed_at: Date | null
    created_at: Date
  }
  greenfield_module_resolved_dependencies: {
    resolution_id: string
    plan_id: string | null
    installation_id: string | null
    account_id: string
    release_id: string
    module_id: string
    relation: string
    target_module_id: string | null
    provided_contract: string | null
    requested_range: string
    resolved_module_id: string | null
    resolved_version: string | null
    installed: boolean
    satisfied: boolean
    blocking: boolean
    degraded: boolean
    reason: string | null
    created_at: Date
    updated_at: Date
  }
  greenfield_module_permission_states: {
    permission_state_id: string
    installation_id: string
    account_id: string
    release_id: string
    module_id: string
    permission: string
    state: string
    required: boolean
    risk: string
    policy_mode: string
    reason: string
    granted_at: Date | null
    denied_at: Date | null
    revoked_at: Date | null
    updated_at: Date
  }
  greenfield_module_capability_registry: {
    capability_registration_id: string
    installation_id: string
    account_id: string
    release_id: string
    module_id: string
    capability: string
    provider_kind: string
    provider_module_id: string | null
    provider_installation_id: string | null
    state: string
    required: boolean
    health_state: string
    declaration: unknown
    reason: string | null
    created_at: Date
    updated_at: Date
  }
  greenfield_module_service_registrations: {
    service_registration_id: string
    installation_id: string
    account_id: string
    release_id: string
    module_id: string
    service_id: string
    service_kind: string
    version: string
    contract_ref: string
    permissions: unknown
    capabilities: unknown
    input_schema_ref: string | null
    output_schema_ref: string | null
    status: string
    health_state: string
    timeout_ms: number
    rate_limit_per_minute: number
    invocation_depth_limit: number
    declaration: unknown
    created_at: Date
    updated_at: Date
  }
  greenfield_module_api_registrations: {api_registration_id: string; installation_id: string; account_id: string; release_id: string; module_id: string; api_id: string; method: string; path: string; input_schema_ref: string | null; output_schema_ref: string | null; permissions: unknown; side_effects: string; idempotent: boolean; status: string; declaration: unknown; created_at: Date; updated_at: Date}
  greenfield_module_hook_registrations: {hook_registration_id: string; installation_id: string; account_id: string; release_id: string; module_id: string; hook_id: string; hook: string; phase: string; target: string; order_index: number; timeout_ms: number; failure_policy: string; status: string; declaration: unknown; created_at: Date; updated_at: Date}
  greenfield_module_lifecycle_transactions: {transaction_id: string; installation_id: string | null; account_id: string; release_id: string | null; module_id: string; action: string; status: string; idempotency_key: string | null; rollback_policy: string; data_retention_choice: string | null; metadata: unknown; started_at: Date; completed_at: Date | null; created_at: Date; updated_at: Date}
  greenfield_module_lifecycle_stages: {stage_id: string; transaction_id: string; stage: string; order_index: number; status: string; failure_code: string | null; metadata: unknown; started_at: Date | null; completed_at: Date | null; created_at: Date}
  greenfield_module_storage_allocations: {allocation_id: string; installation_id: string; account_id: string; release_id: string; module_id: string; storage_key: string; storage_kind: string; scope: string; quota_bytes: number | null; retention_policy: string; encrypted: boolean; export_supported: boolean; deletion_supported: boolean; status: string; declaration: unknown; created_at: Date; updated_at: Date}
  greenfield_data_resources: {resource_id: string; resource_key: string; owner_account_id: string; product_id: string; installation_id: string; release_id: string; schema_id: string; schema_version: string; primary_storage_mode: 'greenfield-records' | 'dedicated-postgres' | 'object-storage' | 'external-service'; backend_service_id: string | null; export_handler: string; delete_handler: string; encryption_classification: 'public' | 'internal' | 'private' | 'sensitive' | 'restricted'; lifecycle_state: 'ACTIVE' | 'DISABLED' | 'QUARANTINED' | 'EXPORT_PENDING' | 'DELETE_PENDING' | 'RETAINED' | 'DELETED'; idempotency_key: string; created_at: Date; updated_at: Date; deleted_at: Date | null}
  greenfield_data_resource_owners: {owner_binding_id: string; resource_id: string; account_id: string; owner_role: 'primary' | 'shared' | 'controller'; provenance: string; created_at: Date; released_at: Date | null}
  greenfield_data_storage_bindings: {binding_id: string; resource_id: string; storage_mode: 'greenfield-records' | 'dedicated-postgres' | 'object-storage' | 'external-service'; service_id: string | null; locator_ref: string; credential_ref: string | null; encryption_classification: 'public' | 'internal' | 'private' | 'sensitive' | 'restricted'; state: 'PROVISIONING' | 'ACTIVE' | 'DEGRADED' | 'RETIRED'; metadata: unknown; created_at: Date; updated_at: Date; retired_at: Date | null}
  greenfield_data_schema_versions: {schema_version_id: string; resource_id: string; schema_id: string; version: string; definition_sha256: string | null; compatibility: 'BACKWARD' | 'FORWARD' | 'FULL' | 'BREAKING' | 'UNSPECIFIED'; release_id: string; state: 'DECLARED' | 'ACTIVE' | 'SUPERSEDED' | 'REVOKED'; declared_at: Date; activated_at: Date | null; superseded_at: Date | null}
  greenfield_data_migration_history: {migration_history_id: string; resource_id: string; migration_id: string; from_version: string; to_version: string; migration_sha256: string; reversible: boolean; state: 'PLANNED' | 'RUNNING' | 'SUCCEEDED' | 'FAILED' | 'ROLLED_BACK'; attempt: number; audit_ref: string; error_class: string | null; started_at: Date | null; finished_at: Date | null; created_at: Date}
  greenfield_data_retention_policies: {retention_policy_id: string; resource_id: string; mode: 'RETAIN' | 'DELETE_ON_UNINSTALL' | 'ARCHIVE_ON_UNINSTALL' | 'TTL' | 'LEGAL_HOLD'; ttl_days: number | null; legal_hold: boolean; policy_version: string; metadata: unknown; created_at: Date; updated_at: Date}
  greenfield_data_backup_policies: {backup_policy_id: string; resource_id: string; responsibility: 'GREENFIELD' | 'PRODUCT_SERVICE' | 'EXTERNAL_PROVIDER' | 'NOT_APPLICABLE'; mode: 'MANAGED' | 'DECLARED' | 'EXTERNAL' | 'NONE'; schedule_ref: string | null; recovery_point_objective_seconds: number | null; recovery_time_objective_seconds: number | null; last_backup_ref: string | null; last_backup_at: Date | null; last_restore_test_at: Date | null; metadata: unknown; created_at: Date; updated_at: Date}
  greenfield_module_secret_refs: {secret_ref: string; installation_id: string; account_id: string; module_id: string; secret_key: string; encrypted_value: Buffer; nonce: Buffer; auth_tag: Buffer; key_version: string; status: string; redacted_descriptor: unknown; created_at: Date; updated_at: Date}
  greenfield_module_job_registrations: {job_registration_id: string; installation_id: string; account_id: string; release_id: string; module_id: string; job_key: string; job_kind: string; function_id: string | null; schedule: string | null; retry_policy: unknown; paused: boolean; status: string; declaration: unknown; created_at: Date; updated_at: Date}
  greenfield_module_ui_contribution_registrations: {ui_registration_id: string; installation_id: string; account_id: string; release_id: string; module_id: string; contribution_key: string; surface: string; status: string; declaration: unknown; created_at: Date; updated_at: Date}
  greenfield_module_service_invocations: {invocation_id: string; caller_installation_id: string; provider_installation_id: string; service_registration_id: string; account_id: string; caller_module_id: string; provider_module_id: string; service_id: string; idempotency_key: string; invocation_depth: number; status: string; input_hash: string; output_hash: string | null; policy_code: string; failure_code: string | null; latency_ms: number | null; redacted_input: unknown; redacted_output: unknown; created_at: Date; completed_at: Date | null}
  greenfield_module_release_integrity: {
    integrity_id: string
    release_id: string
    manifest_sha256: string
    release_sha256: string | null
    schema_sha256: unknown
    settings_schema_sha256: string | null
    source_commit: string
    verified_at: Date | null
    mismatch_at: Date | null
  }
  greenfield_module_quarantines: {quarantine_id: string; release_id: string; reason: string; policy_action: 'warn' | 'disableExecutableContributions' | 'block'; created_by: string | null; created_at: Date; lifted_at: Date | null}
  greenfield_module_revocations: {revocation_id: string; scope: 'release' | 'module' | 'publisher' | 'signingKey'; target_id: string; reason: string; created_by: string | null; created_at: Date}
  greenfield_publisher_signing_keys: {key_id: string; publisher_id: string; algorithm: 'Ed25519'; public_key_pem: string; fingerprint: string; state: 'ACTIVE' | 'ROTATED' | 'REVOKED'; valid_from: Date; valid_until: Date | null; rotated_at: Date | null; rotated_to_key_id: string | null; revoked_at: Date | null; revocation_reason: string | null; registered_by_account_id: string | null; created_at: Date; updated_at: Date}
  greenfield_module_release_signatures: {
    signature_id: string
    release_id: string
    signature_key_id: string
    signature: string
    algorithm: string
    verified_at: Date | null
    revoked_at: Date | null
    statement: unknown | null
    statement_sha256: string | null
    verification_state: 'pending' | 'verified' | 'invalid' | 'unknownKey' | 'revokedKey' | null
    verification_detail: string | null
    public_key_fingerprint: string | null
    observed_at: Date | null
  }
  greenfield_mps_ingestions: {release_id: string | null; manifest_sha256: string}
  greenfield_release_frontends: {release_id: string | null; artifact_sha256: string}
  greenfield_module_sources: {release_id: string; release_tag: string | null}
  greenfield_module_installation_settings: {
    settings_id: string
    installation_id: string
    module_id: string
    scope: 'account' | 'installation' | 'team'
    schema_version: number
    values: unknown
    secret_refs: unknown
    version: number
    updated_by: string | null
    updated_at: Date
  }
  greenfield_module_settings_versions: {
    settings_version_id: string
    settings_id: string
    version: number
    values: unknown
    secret_refs: unknown
    changed_by: string | null
    created_at: Date
  }
  greenfield_tools: {
    tool_id: string
    slug: string
    display_name: string
    availability: string
    manifest: unknown
    created_at: Date
    updated_at: Date
  }
  greenfield_functions: {
    function_id: string
    extension_version_id: string | null
    name: string
    kind: 'remoteHttp' | 'background' | 'native'
    config: unknown
    timeout_ms: number
    created_at: Date
  }
  greenfield_widgets: {
    widget_id: string
    extension_version_id: string | null
    manifest: unknown
    created_at: Date
  }
  greenfield_plugins: {
    plugin_id: string
    extension_version_id: string | null
    manifest: unknown
    created_at: Date
  }
  greenfield_connectors: {
    connector_id: string
    extension_version_id: string | null
    manifest: unknown
    created_at: Date
  }
}

export type ModulaWorkerDb = Kysely<Database>
export type WorkerDb = ModulaWorkerDb

export function createDb(connectionString: string, onPoolError?: (error: Error) => void): ModulaWorkerDb {
  const pool = new pg.Pool({
    connectionString,
    max: 5,
    application_name: 'modula-worker',
  })
  // A PostgreSQL restart invalidates idle pooled clients. Consume that event so
  // the worker loop can reconnect with bounded backoff instead of exiting.
  pool.on('error', error => onPoolError?.(error))
  return new Kysely<Database>({
    dialect: new PostgresDialect({pool}),
  })
}

export const createWorkerDb = createDb
