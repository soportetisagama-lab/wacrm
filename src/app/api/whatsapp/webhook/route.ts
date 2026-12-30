import { NextResponse, after } from 'next/server'
import { createClient } from '@supabase/supabase-js'
import { decrypt, encrypt, isLegacyFormat } from '@/lib/whatsapp/encryption'
import { metaCapiOnButtonTap } from '@/lib/meta-capi/send'
import { getMediaUrl, downloadMedia, sendRequestContactInfo } from '@/lib/whatsapp/meta-api'
import {
  classifyTypedPhone,
  extractTypedPhone,
  normalizePhone,
  type TypedPhoneResult,
} from '@/lib/whatsapp/phone-utils'
import { toRecipientTarget } from '@/lib/whatsapp/recipient'
import {
  findExistingContact,
  findExistingContactByBsuid,
  isUniqueViolation,
} from '@/lib/contacts/dedupe'
import { shouldAutoName } from '@/lib/contacts/auto-name'
import { reopenClosedConversation } from '@/lib/conversations/reopen'
import { verifyMetaWebhookSignature } from '@/lib/whatsapp/webhook-signature'
import { runAutomationsForTrigger } from '@/lib/automations/engine'
import { resolveReplyParent } from '@/lib/whatsapp/template-reply-parent'
import {
  dispatchInboundToFlows,
  matchesKeywordTrigger,
  resolveTemplateButtonAction,
  startFlowRunAtNode,
  startWelcomeAfterMissedCall,
} from '@/lib/flows/engine'
import { engineSendText } from '@/lib/flows/meta-send'
import { restartWelcomeAfterPhoneKnown } from '@/lib/flows/welcome'
import { completeHandoffAwaitingPhone, dispatchInboundToAiReply } from '@/lib/ai/auto-reply'
import { puedeSerReclamo, reclamoEnCurso, turnoDeReclamo } from '@/lib/ai/reclamo'
import {
  ASK_PHONE_TEXT,
  appendPhoneAfterHandoffNote,
  isAwaitingPhoneHandoff,
  loadHandoffDoneWithoutPhone,
} from '@/lib/ai/awaiting-phone'
import {
  derivacionConfigurada,
  esNumeroExtranjero,
  numeroSeDerivara,
  programarDerivacionAuto,
  programarDerivacionExtranjero,
  programarReclasificacionAtc,
} from '@/lib/derivacion-auto'
import { asesorReal, asignarPerfilSinNumero } from '@/lib/conversations/perfil-sin-numero'
import { routeInboundAfterOutboundTransfer } from '@/lib/line-transfer-outbound'
import { routeAcknowledgement } from '@/lib/conversations/acknowledgement'
import {
  conversacionSinTextoReal,
  conversacionVieneDeAnuncio,
  esTextoSinContenido,
  negocioEscribioReciente,
} from '@/lib/conversations/sin-texto-real'
import { routeExtranjeroFueraDePeru } from '@/lib/extranjero-fuera-peru'
import { persistInboundImage } from '@/lib/ai/inbound-image'
import { persistInboundMedia } from '@/lib/whatsapp/inbound-media'
import { dispatchWebhookEvent } from '@/lib/webhooks/deliver'
import { desmarcarPruebaSiEntranteReal } from '@/lib/modo-prueba/servidor'
import { navidadAtiende, responderBotonNavidad } from '@/lib/navidad/envio'
import { sendPushToUser } from '@/lib/notifications/push-send'

// Push notification body for non-text inbound content — mirrors
// WhatsApp's own "📷 Photo" style preview when there's no caption.
const PUSH_MEDIA_LABEL: Record<string, string> = {
  image: '📷 Foto',
  video: '🎥 Video',
  audio: '🎤 Audio',
  document: '📄 Documento',
  location: '📍 Ubicación',
  template: 'Nuevo mensaje',
  interactive: 'Nuevo mensaje',
}
import {
  handleTemplateWebhookChange,
  isTemplateWebhookField,
} from '@/lib/whatsapp/template-webhook'

// The `after()` callback in POST runs within this route's max duration.
// Inbound processing can fan out to per-media Meta verification calls, so
// give it headroom beyond the platform default (Vercel clamps this to the
// plan's ceiling). Tune as needed.
export const maxDuration = 60

// Lazy-initialized to avoid build-time crash when env vars are missing
// eslint-disable-next-line @typescript-eslint/no-explicit-any
let _adminClient: any = null
function supabaseAdmin() {
  if (!_adminClient) {
    _adminClient = createClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.SUPABASE_SERVICE_ROLE_KEY!
    )
  }
  return _adminClient
}

interface WhatsAppMessage {
  id: string
  /**
   * The sender's phone number. Historically always present; Meta now
   * omits it for a message from a user who has adopted a WhatsApp
   * username, unless we've exchanged a message/call with their number
   * in the last 30 days. `from_user_id` below is present regardless,
   * so it — not `from` — is the stable per-message sender identifier.
   * Still typed as required for now: the contact-resolution code that
   * actually handles its absence lands in a follow-up change, and
   * loosening this type ahead of that would just push `undefined`
   * silently into `normalizePhone` call sites that aren't ready for it.
   */
  from: string
  /**
   * BSUID (business-scoped user id) for the sender, e.g.
   * "US.13491208655302741918". Always present once Meta has rolled
   * BSUIDs out to this account, independent of whether the sender has
   * adopted a username — unlike `from`, this never gets omitted.
   */
  from_user_id?: string
  timestamp: string
  type: string
  text?: { body: string }
  image?: { id: string; mime_type: string; caption?: string }
  video?: { id: string; mime_type: string; caption?: string }
  document?: { id: string; mime_type: string; filename?: string; caption?: string }
  audio?: { id: string; mime_type: string }
  sticker?: { id: string; mime_type: string }
  location?: { latitude: number; longitude: number; name?: string; address?: string }
  reaction?: { message_id: string; emoji: string }
  /**
   * Set when the customer taps a button or list row on an interactive
   * message we sent. `button_reply.id` / `list_reply.id` is whatever id
   * we put on the button/row when sending — the Flows engine uses this
   * to advance the per-contact run.
   */
  interactive?: {
    type: 'button_reply' | 'list_reply' | 'call_permission_reply' | 'nfm_reply' | string
    button_reply?: { id: string; title: string }
    list_reply?: { id: string; title: string; description?: string }
    /** Customer answered a call-permission prompt (voice calling enabled on the number). */
    call_permission_reply?: { response?: 'accept' | 'reject' | string; is_permanent?: boolean }
    /** Customer submitted a WhatsApp Flows form. `response_json` is a JSON string. */
    nfm_reply?: { name?: string; body?: string; response_json?: string }
  }
  /**
   * Present on `type: 'unsupported'` — content the Cloud API doesn't
   * deliver (view-once media, polls, video notes, events…). Newer API
   * versions name the kind here; older ones only send `errors`.
   */
  unsupported?: { type?: string }
  errors?: Array<{ code: number; title?: string; message?: string; error_data?: { details?: string } }>
  /**
   * Set when the customer taps a QUICK-REPLY button on a template
   * message (`type: 'button'`) — structurally different from
   * `interactive` above, which is only for buttons/lists WE built and
   * sent (send_buttons/send_list). `payload` is whatever string was
   * configured on the button when the template was created in Meta's
   * template editor (often equal to `text`, not guaranteed).
   */
  button?: { text: string; payload?: string }
  /** Present when the customer swipe-replies to one of our messages. */
  context?: { id: string }
  /**
   * Present on the message that resulted from a Click-To-WhatsApp ad
   * (Meta may attach this to the first inbound message from that click,
   * or to a later one if the lead returns via a different ad). Captured
   * into `conversation_referrals` — see saveReferralIfPresent below.
   */
  referral?: {
    source_id?: string
    source_url?: string
    headline?: string
    body?: string
    media_type?: string
    image_url?: string
    video_url?: string
    ctwa_clid?: string
  }
  /**
   * Present only on `type: 'contacts'` messages — the customer shared
   * one or more contact cards. Confirmed against Meta's docs
   * (developers.facebook.com/documentation/business-messaging/whatsapp/business-scoped-user-ids/):
   * the phone number is already structured (`phones[0].phone`), no
   * vCard parsing needed.
   *
   * `origin` on the first entry distinguishes why this arrived:
   *   - 'contact_request' — the customer tapped our REQUEST_CONTACT_INFO
   *     button and shared their own number. Only this case should
   *     promote the phone onto a BSUID-only contact — see
   *     promoteBsuidContactPhoneIfRequested.
   *   - 'other' — an unprompted contact card shared in normal
   *     conversation (could be anyone's number, not necessarily the
   *     sender's own). Must NOT touch BSUID resolution.
   */
  contacts?: Array<{
    origin?: 'contact_request' | 'other'
    name?: { formatted_name?: string }
    phones?: Array<{ phone: string; type?: string; wa_id?: string }>
  }>
}

interface WhatsAppCallEvent {
  id: string
  from?: string
  from_user_id?: string
  to?: string
  event: 'connect' | 'terminate' | string
  direction?: 'USER_INITIATED' | 'BUSINESS_INITIATED' | string
  timestamp?: string
  status?: string
  duration?: number
  session?: { sdp_type: string; sdp: string }
}

interface WhatsAppWebhookEntry {
  id: string
  changes: Array<{
    value: {
      messaging_product: string
      metadata: {
        display_phone_number: string
        phone_number_id: string
      }
      contacts?: Array<{
        profile: { name: string; username?: string }
        /**
         * Phone number of whoever sent the message this `contacts[]`
         * entry describes. Same 30-day/username caveat as
         * `WhatsAppMessage.from` — kept required for now for the same
         * reason (see that field's comment); the contact-resolution
         * code that branches on its absence lands in a follow-up change.
         */
        wa_id: string
        /** BSUID — see WhatsAppMessage.from_user_id. Always present. */
        user_id?: string
      }>
      messages?: WhatsAppMessage[]
      /** field === 'calls' — Calling API events (see handleCallsChange). */
      calls?: WhatsAppCallEvent[]
      statuses?: Array<{
        id: string
        status: string
        timestamp: string
        recipient_id: string
        errors?: Array<{
          code: number
          title?: string
          message?: string
          error_data?: { details?: string }
        }>
      }>
    }
    field: string
  }>
}

// GET - Webhook verification
export async function GET(request: Request) {
  try {
    const { searchParams } = new URL(request.url)
    const mode = searchParams.get('hub.mode')
    const challenge = searchParams.get('hub.challenge')
    const verifyToken = searchParams.get('hub.verify_token')

    if (mode !== 'subscribe' || !challenge || !verifyToken) {
      return NextResponse.json(
        { error: 'Missing verification parameters' },
        { status: 400 }
      )
    }

    // Fetch all whatsapp configs to check verify tokens
    const { data: configs, error: configError } = await supabaseAdmin()
      .from('whatsapp_config')
      .select('id, verify_token')

    if (configError || !configs) {
      console.error('Error fetching configs for verification:', configError)
      return NextResponse.json(
        { error: 'Verification failed' },
        { status: 403 }
      )
    }

    // Check if any config's verify_token matches. Also collect the
    // matching row so we can opportunistically upgrade its token to
    // GCM if it was still in the legacy CBC format.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let matchedConfig: any = null
    for (const config of configs) {
      if (!config.verify_token) continue
      try {
        if (decrypt(config.verify_token) === verifyToken) {
          matchedConfig = config
          break
        }
      } catch {
        // Malformed / wrong-key token row — skip it and keep checking.
      }
    }

    if (matchedConfig) {
      // Fire-and-forget GCM upgrade. Safe to run on every subscribe
      // since it's a no-op once the column is already GCM.
      if (isLegacyFormat(matchedConfig.verify_token)) {
        void supabaseAdmin()
          .from('whatsapp_config')
          .update({ verify_token: encrypt(verifyToken) })
          .eq('id', matchedConfig.id)
          .then(({ error }: { error: unknown }) => {
            if (error) {
              console.warn(
                '[webhook] verify_token GCM upgrade failed:',
                (error as { message?: string })?.message ?? error,
              )
            }
          })
      }
      // Return challenge as plain text
      return new Response(challenge, {
        status: 200,
        headers: { 'Content-Type': 'text/plain' },
      })
    }

    return NextResponse.json(
      { error: 'Verification token mismatch' },
      { status: 403 }
    )
  } catch (error) {
    console.error('Error in webhook GET verification:', error)
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 }
    )
  }
}

// POST - Receive messages
export async function POST(request: Request) {
  // Read raw body first so we can HMAC-verify the exact bytes Meta
  // signed. request.json() would re-encode and break the signature.
  const rawBody = await request.text()
  const signature = request.headers.get('x-hub-signature-256')

  if (!verifyMetaWebhookSignature(rawBody, signature)) {
    // 401 (not 200) — we want Meta's delivery dashboard to show failures
    // loudly if a misconfiguration causes signatures to stop matching,
    // rather than silently eating events.
    console.warn('[webhook] rejected request with invalid signature')
    return NextResponse.json({ error: 'Invalid signature' }, { status: 401 })
  }

  let body: { entry?: WhatsAppWebhookEntry[] }
  try {
    body = JSON.parse(rawBody)
  } catch {
    return NextResponse.json({ error: 'Invalid JSON' }, { status: 400 })
  }

  // Process AFTER the response so we ack Meta within their ~20s timeout
  // (a slow ack triggers Meta retries + duplicate inserts), while still
  // guaranteeing the work runs to completion.
  //
  // This MUST use `after()` rather than a detached `processWebhook(body)`
  // promise: on serverless platforms (we run on Vercel) the function can
  // be frozen or terminated the moment the response is sent, so a floating
  // promise's DB writes are not guaranteed to finish. That dropped a
  // non-deterministic *subset* of inbound messages — contacts/conversations
  // were created but the message insert never landed, leaving conversations
  // that show in the inbox with an empty thread, and no logs to explain it
  // (see issue #301). `after()` hands the callback to the runtime, which
  // keeps the function alive until it resolves (within the route's
  // maxDuration).
  after(async () => {
    try {
      await processWebhook(body)
    } catch (error) {
      console.error('Error processing webhook:', error)
    }
  })

  return NextResponse.json({ status: 'received' }, { status: 200 })
}

async function processWebhook(body: { entry?: WhatsAppWebhookEntry[] }) {
  if (!body.entry) return

  for (const entry of body.entry) {
    for (const change of entry.changes) {
      // Template-lifecycle events (status / quality / components
      // updates from Meta) come in on a different change.field and
      // have a different value shape — route them through the
      // dedicated handler. Skip the messaging branches below so we
      // don't try to read message-shaped fields off a template event.
      if (isTemplateWebhookField(change.field)) {
        await handleTemplateWebhookChange(
          { field: change.field, value: change.value as unknown },
          supabaseAdmin(),
        )
        continue
      }

      const value = change.value

      if (change.field === 'calls') {
        await handleCallsChange(value)
        continue
      }

      // Handle status updates
      if (value.statuses) {
        for (const status of value.statuses) {
          await handleStatusUpdate(status)
        }
      }

      // Handle incoming messages
      if (!value.messages || !value.contacts) continue

      const phoneNumberId = value.metadata.phone_number_id

      // Find user's config by phone_number_id. `.single()` returns
      // PGRST116 for both 0 rows AND ≥2 rows — distinguish them so
      // operators see the real cause in logs. ≥2 rows shouldn't happen
      // post-migration 013 (UNIQUE constraint), but a row created
      // before the constraint, or a race, would still surface here.
      const { data: configRows, error: configError } = await supabaseAdmin()
        .from('whatsapp_config')
        .select('*')
        .eq('phone_number_id', phoneNumberId)

      if (configError) {
        console.error(
          'Error fetching whatsapp_config for phone_number_id:',
          phoneNumberId,
          configError
        )
        continue
      }

      if (!configRows || configRows.length === 0) {
        console.error('No config found for phone_number_id:', phoneNumberId)
        continue
      }

      if (configRows.length > 1) {
        console.error(
          `Multiple configs (${configRows.length}) found for phone_number_id:`,
          phoneNumberId,
          '— inbound message dropped. Resolve duplicates so each number maps to a single account.',
          'Account owners:',
          configRows.map((r: { account_id: string; user_id: string }) => `${r.account_id} (admin ${r.user_id})`)
        )
        continue
      }

      const config = configRows[0]

      const decryptedAccessToken = decrypt(config.access_token)

      for (let i = 0; i < value.messages.length; i++) {
        const message = value.messages[i]
        const contact = value.contacts[i] || value.contacts[0]

        await processMessage(
          message,
          contact,
          // Tenancy — drives every contact / conversation lookup
          // and the engines' active-row dispatch.
          config.account_id,
          // Audit / sender-of-record — used as the user_id on row
          // inserts that need it for NOT NULL FK compliance. Always
          // the admin who saved the WhatsApp config.
          config.user_id,
          decryptedAccessToken,
          phoneNumberId,
          // Gates ONLY the proactive REQUEST_CONTACT_INFO send — never
          // whether the contact/conversation get created (that always
          // happens, unconditionally, in findOrCreateContact above).
          config.bsuid_request_contact_info_enabled ?? false
        )
      }
    }
  }
}

// ---- Calling API ---------------------------------------------------
// `connect` = a customer is calling: record the call (with Meta's SDP
// offer) so the inbox rings — the conversation's Asesor, or the
// broad-visibility roles when it's unassigned (whatsapp_calls.ring_user_id,
// migration 071). The agent's browser answers over WebRTC through
// /api/whatsapp/calls/[id]. `terminate` = it's over, answered or not.

async function handleCallsChange(value: WhatsAppWebhookEntry['changes'][number]['value']) {
  const calls = value.calls ?? []
  const phoneNumberId = value.metadata.phone_number_id
  const admin = supabaseAdmin()

  // Outbound call progress (RINGING / ACCEPTED / REJECTED) arrives as
  // `statuses` keyed by the call id.
  for (const st of value.statuses ?? []) {
    const s = st.status?.toUpperCase()
    if (s === 'ACCEPTED') {
      await admin
        .from('whatsapp_calls')
        .update({ status: 'accepted', answered_at: new Date().toISOString() })
        .eq('wa_call_id', st.id)
        .eq('status', 'ringing')
    } else if (s === 'REJECTED') {
      await admin
        .from('whatsapp_calls')
        .update({ status: 'rejected', ended_at: new Date().toISOString() })
        .eq('wa_call_id', st.id)
        .eq('status', 'ringing')
    }
  }
  if (calls.length === 0) return

  for (const call of calls) {
    if (call.event === 'terminate') {
      const { data: row } = await admin
        .from('whatsapp_calls')
        .select('id, status, direction, conversation_id, contact_id, account_id, created_at')
        .eq('wa_call_id', call.id)
        .maybeSingle()
      if (!row) continue
      // Our own hang-up / reject already wrote the final status; Meta's
      // terminate then only adds the authoritative duration.
      const answered =
        row.status === 'accepted' || row.status === 'ended' || (call.duration ?? 0) > 0
      const status = answered
        ? 'ended'
        : row.status === 'ringing'
          ? 'missed'
          : row.status
      await admin
        .from('whatsapp_calls')
        .update({
          status,
          ended_at: new Date().toISOString(),
          ...(call.duration != null ? { duration_seconds: call.duration } : {}),
        })
        .eq('id', row.id)
      // A customer who only called (never wrote) would otherwise sit in
      // the inbox as "no messages yet" — show the call as the preview.
      if (row.direction === 'inbound' && row.conversation_id) {
        await admin
          .from('conversations')
          .update({
            last_message_text: status === 'ended' ? '📞 Llamada de voz' : '📞 Llamada perdida',
            last_message_at: row.created_at,
            updated_at: new Date().toISOString(),
          })
          .eq('id', row.conversation_id)
          .or(`last_message_at.is.null,last_message_at.lte."${row.created_at}"`)
      }
      // Primera vez que nos contacta, solo con una llamada que nadie
      // contestó: igual recibe la bienvenida (sin asesor asignado; ver
      // startWelcomeAfterMissedCall). Solo si este terminate cerró la
      // llamada recién (un replay ya la encuentra en missed/rejected).
      if (
        !answered &&
        row.status === 'ringing' &&
        row.direction === 'inbound' &&
        row.conversation_id &&
        row.contact_id &&
        row.account_id
      ) {
        await startWelcomeAfterMissedCall({
          accountId: row.account_id,
          contactId: row.contact_id,
          conversationId: row.conversation_id,
          waCallId: call.id,
        })
      }
      continue
    }

    // Outbound: the customer's WhatsApp answered our offer — hand the SDP
    // answer to the caller's browser (it listens on this row).
    if (call.event === 'connect' && call.direction === 'BUSINESS_INITIATED') {
      if (call.session?.sdp) {
        await admin
          .from('whatsapp_calls')
          .update({ answer_sdp: call.session.sdp })
          .eq('wa_call_id', call.id)
      }
      continue
    }

    if (call.event !== 'connect') continue

    const { data: configRows } = await admin
      .from('whatsapp_config')
      .select('account_id, user_id')
      .eq('phone_number_id', phoneNumberId)
    if (!configRows || configRows.length !== 1) {
      console.error('[webhook] call: no unique config for phone_number_id:', phoneNumberId)
      continue
    }
    const config = configRows[0]

    const profile = value.contacts?.[0]
    const outcome = await findOrCreateContact(
      config.account_id,
      config.user_id,
      normalizePhone(call.from ?? profile?.wa_id ?? ''),
      call.from_user_id ?? profile?.user_id ?? null,
      profile?.profile?.name ?? '',
    )
    if (!outcome) continue
    const convResult = await findOrCreateConversation(
      config.account_id,
      config.user_id,
      outcome.contact.id,
    )
    const conversation = convResult?.conversation
    // The "@" profile (no-phone chats) can't answer: ring the team instead.
    const ringUserId: string | null = await asesorReal(admin, conversation?.assigned_agent_id ?? null)

    const callAt = new Date().toISOString()
    const { data: inserted, error } = await admin.from('whatsapp_calls').upsert(
      {
        created_at: callAt,
        account_id: config.account_id,
        conversation_id: conversation?.id ?? null,
        contact_id: outcome.contact.id,
        wa_call_id: call.id,
        phone_number_id: phoneNumberId,
        direction: 'inbound',
        status: 'ringing',
        offer_sdp: call.session?.sdp ?? null,
        ring_user_id: ringUserId,
      },
      { onConflict: 'wa_call_id', ignoreDuplicates: true },
    ).select('id')
    if (error) {
      console.error('[webhook] call: failed to record incoming call:', error)
      continue
    }
    // Ringing shows in the inbox right away, on top of the list — a
    // customer who calls without writing first would otherwise sit at the
    // bottom with no preview until the call ends. Skipped on a replayed
    // connect (nothing inserted). The terminate below swaps the text for
    // the outcome; it matches on this same timestamp.
    if (conversation && inserted && inserted.length > 0) {
      await admin
        .from('conversations')
        .update({
          last_message_text: '📞 Llamada entrante…',
          last_message_at: callAt,
          updated_at: callAt,
        })
        .eq('id', conversation.id)
    }

    // Phone in a pocket / app in the background: the assignee still
    // hears about it. Tapping opens the chat, where the call rings if
    // it's still live.
    // Unassigned → every ATC member (the only ones it rings for).
    if (conversation) {
      let targets: string[] = ringUserId ? [ringUserId] : []
      if (!ringUserId) {
        const { data: atc } = await admin
          .from('profiles')
          .select('user_id')
          .eq('account_id', config.account_id)
          .eq('account_role', 'atc')
        targets = (atc ?? []).map((p: { user_id: string }) => p.user_id)
      }
      for (const target of targets) {
        sendPushToUser(target, {
          title: 'Llamada entrante',
          body: outcome.contact.name || outcome.contact.phone || 'WhatsApp',
          data: { conversationId: conversation.id },
        }).catch((err) => console.error('[webhook] call push failed:', err))
      }
    }
  }
}

// The happy-path status ladder — pending → sent → delivered → read →
// replied. Webhook replays must never regress a recipient back down
// this ladder.
//
// `failed` is NOT on this ladder. It's a terminal side branch that is
// only valid from the early states (pending / sent) — once Meta has
// delivered or the user has read or replied, a later "failed" status
// event is a bug in Meta's pipeline or a spoof attempt and must be
// ignored.
const RECIPIENT_STATUS_LADDER = [
  'pending',
  'sent',
  'delivered',
  'read',
  'replied',
] as const

function ladderLevel(s: string): number {
  const idx = (RECIPIENT_STATUS_LADDER as readonly string[]).indexOf(s)
  return idx < 0 ? -1 : idx
}

/**
 * Can a recipient transition from `current` to `incoming`?
 *   - Along the ladder, only forward moves are allowed.
 *   - `failed` is accepted only from `pending` or `sent`; it's refused
 *     once the recipient has reached any of the success states.
 */
function isValidStatusTransition(current: string, incoming: string): boolean {
  if (incoming === 'failed') {
    return current === 'pending' || current === 'sent'
  }
  if (current === 'failed') {
    return false // failed is terminal
  }
  const ci = ladderLevel(current)
  const ii = ladderLevel(incoming)
  if (ii < 0) return false // unknown incoming status
  if (ci < 0) return true // unknown current — accept anything on the ladder
  return ii > ci
}

async function handleStatusUpdate(status: {
  id: string
  status: string
  timestamp: string
  recipient_id: string
  errors?: Array<{
    code: number
    title?: string
    message?: string
    error_data?: { details?: string }
  }>
}) {
  // Meta includes errors[0] only on a `failed` status. `message` and
  // `title` sometimes repeat the same text — prefer `message`, fall
  // back to `title` so a failed send is diagnosable from the DB
  // instead of a bare "failed" with no reason (issue found live: two
  // failed template sends with nothing else captured anywhere).
  const firstError = status.status === 'failed' ? status.errors?.[0] : undefined
  const errorMessage = firstError ? firstError.message || firstError.title || null : undefined

  // 1) Mirror onto messages (legacy behavior) — Meta's status values
  //    already match the CHECK constraint on messages.status. No
  //    `.select()`: message_id is NOT unique (migration 009 — Meta ids
  //    repeat across numbers), so this updates 0..N rows and must not
  //    assume a single row.
  const { error: msgErr } = await supabaseAdmin()
    .from('messages')
    .update({
      status: status.status,
      ...(firstError && { error_code: firstError.code, error_message: errorMessage }),
    })
    .eq('message_id', status.id)

  if (msgErr) {
    console.error('Error updating message status:', msgErr)
  }

  // Webhook fan-out for this status change happens at the END of this
  // handler (after the broadcast mirror below), so a slow subscriber
  // endpoint can't delay the broadcast_recipients update.

  // 2) Mirror onto broadcast_recipients via whatsapp_message_id
  //    (added in migration 003). The aggregate trigger on
  //    broadcast_recipients re-derives the parent broadcast's
  //    sent/delivered/read/failed counts automatically.
  const tsIso = new Date(parseInt(status.timestamp) * 1000).toISOString()

  const { data: recipient, error: recFetchErr } = await supabaseAdmin()
    .from('broadcast_recipients')
    .select('id, status')
    .eq('whatsapp_message_id', status.id)
    .maybeSingle()

  if (recFetchErr) {
    console.error('Error fetching broadcast recipient:', recFetchErr)
  } else if (
    recipient &&
    // Guard transitions — forward-only on the success ladder, and
    // `failed` only from pre-delivered states.
    isValidStatusTransition(recipient.status, status.status)
  ) {
    const update: Record<string, unknown> = { status: status.status }
    if (status.status === 'sent' && !('sent_at' in update)) update.sent_at = tsIso
    if (status.status === 'delivered') update.delivered_at = tsIso
    if (status.status === 'read') update.read_at = tsIso
    if (firstError) update.error_message = errorMessage

    const { error: recUpdateErr } = await supabaseAdmin()
      .from('broadcast_recipients')
      .update(update)
      .eq('id', recipient.id)

    if (recUpdateErr) {
      console.error('Error updating broadcast recipient status:', recUpdateErr)
    }
  }

  // 3) Webhook fan-out for messages we store (inbox / API sends).
  //    Runs last so a slow subscriber can't delay the mirrors above.
  //    Bounded to one row (message_id isn't unique) purely to resolve
  //    the owning account for delivery.
  const { data: msgRow } = await supabaseAdmin()
    .from('messages')
    .select('conversation_id, conversations(account_id)')
    .eq('message_id', status.id)
    .limit(1)
    .maybeSingle()

  if (msgRow) {
    const conv = msgRow.conversations as { account_id: string } | null
    const accountId = conv?.account_id
    if (accountId) {
      await dispatchWebhookEvent(
        supabaseAdmin(),
        accountId,
        'message.status_updated',
        {
          whatsapp_message_id: status.id,
          conversation_id: msgRow.conversation_id,
          status: status.status,
        }
      )
    }
  }
}

/**
 * If an inbound message's sender is on a still-unreplied
 * broadcast_recipients row, flip it to `replied` so the reply count
 * advances on the parent broadcast.
 *
 * Runs on a best-effort basis — failures here must not break the
 * main inbound-message flow, so errors are swallowed with a log.
 */
async function flagBroadcastReplyIfAny(accountId: string, contactId: string) {
  try {
    // Most recent outbound broadcast in this account that hasn't
    // been replied to yet. Account-scoped so a shared inbox reply
    // marks the broadcast as replied regardless of which teammate
    // sent it.
    const { data: recs, error } = await supabaseAdmin()
      .from('broadcast_recipients')
      .select('id, status, broadcast_id, broadcasts!inner(account_id)')
      .eq('contact_id', contactId)
      .eq('broadcasts.account_id', accountId)
      .in('status', ['sent', 'delivered', 'read'])
      .order('created_at', { ascending: false })
      .limit(1)

    if (error || !recs || recs.length === 0) return

    const row = recs[0]
    // Gated on the status again so a concurrent inbound message that
    // already flipped the row doesn't count (or tag) twice.
    const { data: flipped, error: updErr } = await supabaseAdmin()
      .from('broadcast_recipients')
      .update({ status: 'replied', replied_at: new Date().toISOString() })
      .eq('id', row.id)
      .in('status', ['sent', 'delivered', 'read'])
      .select('id')

    if (updErr) {
      console.error('Error marking broadcast recipient replied:', updErr)
      return
    }
    if (!flipped || flipped.length === 0) return

    await tagBroadcastReplierIfConfigured(accountId, contactId, row.broadcast_id)
  } catch (err) {
    console.error('flagBroadcastReplyIfAny failed:', err)
  }
}

/**
 * "Etiqueta para quienes respondan" (migrations 090/091): when the
 * broadcast has a `reply_tag_id` pointing to a Difusiones tag, put it on
 * the contact that just replied. Read in
 * its own query so the replied flag keeps working before 090 is applied.
 * Best-effort: errors are logged, never thrown.
 */
async function tagBroadcastReplierIfConfigured(
  accountId: string,
  contactId: string,
  broadcastId: string
) {
  try {
    const { data: bc, error: bcErr } = await supabaseAdmin()
      .from('broadcasts')
      .select('reply_tag_id')
      .eq('id', broadcastId)
      .eq('account_id', accountId)
      .maybeSingle()
    if (bcErr || !bc?.reply_tag_id) return

    // The tag must belong to the same account (the FK alone doesn't
    // guarantee it) and be a Difusiones tag (migration 091) — a
    // commercial tag is never put on repliers.
    const { data: tag } = await supabaseAdmin()
      .from('tags')
      .select('id')
      .eq('id', bc.reply_tag_id)
      .eq('account_id', accountId)
      .eq('is_broadcast', true)
      .maybeSingle()
    if (!tag) return

    const { error: tagErr } = await supabaseAdmin()
      .from('contact_tags')
      .upsert(
        { contact_id: contactId, tag_id: tag.id },
        { onConflict: 'contact_id,tag_id', ignoreDuplicates: true }
      )
    if (tagErr) {
      console.error('Error tagging broadcast replier:', tagErr)
    }
  } catch (err) {
    console.error('tagBroadcastReplierIfConfigured failed:', err)
  }
}

// Meta message types with no usable chat text for the general auto-reply
// assistant — even when one HAS a caption, buildConversationContext
// filters it out (content_type stays image/video/audio/document, never
// 'text'), so the model would never see it. dispatchInboundToAiReply
// still runs for these (isTextMessage:false) so its own eligibility
// gates decide whether the fixed "text only" nudge should fire at all.
const NON_TEXT_AUTO_REPLY_MEDIA_TYPES = new Set([
  'image',
  'video',
  'audio',
  'sticker',
  'document',
])

// Deterministic — checked on every inbound text message regardless of
// which flow/node (if any) the contact is currently in, so an opt-out
// said mid-menu or with no active run at all still lands. Not run
// through the collect_ai model: that only fires when a collect_ai node
// is the one currently suspended, which would miss every other case —
// see the design discussion that landed this. Kept as its own fixed
// list (not per-account configurable) since this is closer to a
// consent/compliance mechanism ("STOP") than business-voice copy.
const NUDGE_OPT_OUT_KEYWORDS = [
  'no me escribas',
  'no me envies',
  'no me envíes',
  'dejame en paz',
  'déjame en paz',
  'no más recordatorios',
  'no mas recordatorios',
  'no me molestes',
]

/**
 * If the inbound text matches an opt-out phrase, flag the CONTACT (not
 * the flow/run) as opted out of future collect_ai inactivity nudges —
 * `contacts.ai_nudge_opt_out` applies to every flow/run for this
 * contact going forward, not just the current one. Confirms back to
 * the customer once (the `.eq('ai_nudge_opt_out', false)` guard makes
 * the UPDATE a no-op on repeat mentions, so `updated` comes back empty
 * and we skip re-sending the confirmation).
 *
 * Runs on a best-effort basis, same contract as `flagBroadcastReplyIfAny`
 * — failures here must not break the main inbound-message flow.
 */
async function flagNudgeOptOutIfRequested(
  accountId: string,
  contactId: string,
  conversationId: string,
  configOwnerUserId: string,
  text: string,
) {
  try {
    if (!text.trim()) return
    if (
      !matchesKeywordTrigger(text, {
        keywords: NUDGE_OPT_OUT_KEYWORDS,
        match_type: 'contains',
      })
    ) {
      return
    }

    const { data: updated, error } = await supabaseAdmin()
      .from('contacts')
      .update({ ai_nudge_opt_out: true, ai_nudge_opt_out_at: new Date().toISOString() })
      .eq('id', contactId)
      .eq('account_id', accountId)
      .eq('ai_nudge_opt_out', false)
      .select('id')

    if (error) {
      console.error('[webhook] flagNudgeOptOutIfRequested update failed:', error.message)
      return
    }
    if (!updated || updated.length === 0) return // already opted out — no repeat confirmation

    await engineSendText({
      accountId,
      userId: configOwnerUserId,
      conversationId,
      contactId,
      text: 'Listo, no te voy a enviar más recordatorios. Si necesitas algo más, aquí estoy.',
    })
  } catch (err) {
    console.error('[webhook] flagNudgeOptOutIfRequested failed:', err)
  }
}

// Node the "Sí, quiero info" template button re-enters — hardcoded to
// this one template's known follow-up, not a general per-account
// config. See the design discussion that landed this: one template,
// two buttons, deliberately narrow scope rather than a generic
// "template button routing" system.
const TEMPLATE_BUTTON_QUOTE_NODE_KEY = 'collect_inox_quote'

const TEMPLATE_BUTTON_CLOSE_TEXT =
  '¡Gracias por avisarnos! Si más adelante te interesa, con gusto te ayudamos. Que tengas un buen día.'

/**
 * Handle a tap on one of b1_no_respuesta's two quick-reply buttons.
 * These arrive with NO active flow_run — the template is sent well
 * after any prior conversation ended — so this is the only thing that
 * reacts to them: `dispatchInboundToFlows` can't (entry triggers are
 * text/keyword-only, never button-driven — see `findEntryFlow`), and
 * `dispatchInboundToAiReply` would just treat the tap as freeform text
 * if it happens to fire at all.
 *
 * Returns whether it recognized + handled the tap, so the caller can
 * suppress the generic flow/automations/AI-reply dispatch for this
 * inbound — same reasoning as `flowConsumed` elsewhere in this file:
 * without this, a coincidental keyword match or the general assistant
 * could react a second time to the same tap.
 */
async function handleTemplateButtonReply(
  accountId: string,
  contactId: string,
  conversationId: string,
  configOwnerUserId: string,
  buttonText: string,
): Promise<boolean> {
  const action = resolveTemplateButtonAction(buttonText)
  if (!action) return false

  try {
    if (action.action === 'close') {
      await engineSendText({
        accountId,
        userId: configOwnerUserId,
        conversationId,
        contactId,
        text: TEMPLATE_BUTTON_CLOSE_TEXT,
      })
      return true
    }

    // action.action === 'start_quote' — find which flow (in THIS
    // account) owns the collect_inox_quote node. node_key isn't a real
    // FK (see types.ts), so this goes through flow_nodes directly,
    // scoped by the flows.account_id it embeds.
    const { data: node, error } = await supabaseAdmin()
      .from('flow_nodes')
      .select('flow_id, flows!inner(account_id)')
      .eq('node_key', TEMPLATE_BUTTON_QUOTE_NODE_KEY)
      .eq('node_type', 'collect_ai')
      .eq('flows.account_id', accountId)
      .limit(1)
      .maybeSingle()

    if (error || !node) {
      // A misconfigured/renamed node is an infra-level problem the
      // generic dispatch couldn't meaningfully recover from either —
      // log loudly (so it's visible, not silently swallowed) and still
      // suppress the fallback paths rather than let a coincidental
      // keyword match or the general assistant improvise a reply to a
      // button tap.
      console.error(
        '[webhook] handleTemplateButtonReply: collect_inox_quote node not found for account',
        accountId,
        error?.message,
      )
      return true
    }

    await startFlowRunAtNode({
      accountId,
      flowId: node.flow_id as string,
      nodeKey: TEMPLATE_BUTTON_QUOTE_NODE_KEY,
      contactId,
      conversationId,
      startedVia: { reason: 'template_button_reply', button_text: buttonText },
    })
    return true
  } catch (err) {
    console.error('[webhook] handleTemplateButtonReply failed:', err)
    return true
  }
}

/**
 * Resolve a Meta-side message_id into the matching internal UUID, scoped
 * to one conversation. Returns null when we never received the parent
 * (e.g. a swipe-reply to a message older than this CRM install).
 */
async function lookupInternalIdByMetaId(
  metaId: string,
  conversationId: string
): Promise<string | null> {
  const { data, error } = await supabaseAdmin()
    .from('messages')
    .select('id')
    .eq('message_id', metaId)
    .eq('conversation_id', conversationId)
    .maybeSingle()
  if (error) {
    console.error('[webhook] lookupInternalIdByMetaId failed:', error.message)
    return null
  }
  return data?.id ?? null
}

/**
 * Persist an inbound reaction. WhatsApp reactions are not new messages —
 * they're per-(target, actor) state. We upsert / delete on
 * `message_reactions`, never write a row into `messages`.
 *
 * Best-effort: a missing parent (we never received it) is logged and
 * skipped so the webhook still acks 200 to Meta.
 */
async function handleReaction(
  message: WhatsAppMessage,
  conversationId: string,
  contactId: string
) {
  const reaction = message.reaction
  if (!reaction?.message_id) return

  const targetInternalId = await lookupInternalIdByMetaId(
    reaction.message_id,
    conversationId
  )
  if (!targetInternalId) {
    console.warn(
      '[webhook] reaction target message not found; skipping',
      reaction.message_id
    )
    return
  }

  // Empty emoji = removal (per Meta's Cloud API spec).
  if (!reaction.emoji) {
    const { error: delError } = await supabaseAdmin()
      .from('message_reactions')
      .delete()
      .eq('message_id', targetInternalId)
      .eq('actor_type', 'customer')
      .eq('actor_id', contactId)
    if (delError) {
      console.error('[webhook] reaction delete failed:', delError.message)
    }
    return
  }

  const { error: upsertError } = await supabaseAdmin()
    .from('message_reactions')
    .upsert(
      {
        message_id: targetInternalId,
        conversation_id: conversationId,
        actor_type: 'customer',
        actor_id: contactId,
        emoji: reaction.emoji,
      },
      { onConflict: 'message_id,actor_type,actor_id' }
    )
  if (upsertError) {
    console.error('[webhook] reaction upsert failed:', upsertError.message)
  }
}

/**
 * Keep the full Meta payload of a WhatsApp Flows form submission as a
 * contact note. The CRM never sends Flows itself, so every nfm_reply
 * comes from something on Meta's side (e.g. one that arrived carrying
 * only a `signup_id`) — the raw message is what identifies its origin.
 * Best-effort, like saveReferralIfPresent.
 */
async function saveFlowFormPayloadIfPresent(
  message: WhatsAppMessage,
  accountId: string,
  userId: string,
  contactId: string
) {
  if (!message.interactive?.nfm_reply) return
  const raw = JSON.stringify(message, null, 2)
  console.log('[webhook] nfm_reply payload:', raw)
  try {
    const { error } = await supabaseAdmin().from('contact_notes').insert({
      contact_id: contactId,
      account_id: accountId,
      user_id: userId,
      note_text: `🧾 Formulario de WhatsApp recibido. Mensaje completo de Meta (sirve para identificar de dónde vino):\n${raw}`,
    })
    if (error) console.error('[webhook] Error saving nfm_reply payload note:', error)
  } catch (err) {
    console.error('[webhook] Error saving nfm_reply payload note:', err)
  }
}

/**
 * Persist a Click-To-WhatsApp ad referral, if this message carries one.
 * Meta can attach `referral` to more than one inbound message per
 * conversation (a lead returning via a different ad later on), so this
 * always inserts a new row rather than upserting — conversation_referrals
 * keeps the full attribution history, not just the first touch.
 *
 * Best-effort: a failure here must not break the main inbound-message
 * flow, so errors are swallowed with a log (mirrors flagBroadcastReplyIfAny).
 */
async function saveReferralIfPresent(
  message: WhatsAppMessage,
  accountId: string,
  conversationId: string,
  contactId: string
) {
  const referral = message.referral
  if (!referral) return

  try {
    const { error } = await supabaseAdmin().from('conversation_referrals').insert({
      account_id: accountId,
      conversation_id: conversationId,
      contact_id: contactId,
      source_id: referral.source_id ?? null,
      source_url: referral.source_url ?? null,
      headline: referral.headline ?? null,
      body: referral.body ?? null,
      media_type: referral.media_type ?? null,
      image_url: referral.image_url ?? null,
      video_url: referral.video_url ?? null,
      ctwa_clid: referral.ctwa_clid ?? null,
      created_at: new Date(parseInt(message.timestamp) * 1000).toISOString(),
    })
    if (error) {
      console.error('[webhook] Error inserting conversation referral:', error)
    }
    // Meta Conversions API: LeadSubmitted is no longer sent here. It goes
    // out when the lead gets a contact status in xlr8 (CONTESTADO or later),
    // via the tag hooks in lib/meta-capi/send.ts.
  } catch (err) {
    console.error('[webhook] saveReferralIfPresent failed:', err)
  }
}

/**
 * Proactively ask a BSUID-only contact for their phone number via the
 * REQUEST_CONTACT_INFO button (migration 042) — gated by
 * whatsapp_config.bsuid_request_contact_info_enabled at the call
 * site. Re-fires on every inbound message from that contact for as
 * long as `contactRecord.phone` stays null — deliberate product
 * choice (no cooldown, no cap): the lead is worth little without a
 * real phone number, so we keep asking until either they share it
 * (promoteBsuidContactPhoneIfRequested picks it up) or an agent takes
 * over the conversation by hand.
 *
 * NOT YET EMPIRICALLY VERIFIED: `to` is used here for the BSUID
 * target, matching every other BSUID send path in this codebase
 * (resolveRecipient — send-message.ts, flows/automations meta-send,
 * react/route.ts). Meta's own docs describe an alternative top-level
 * `recipient` field for BSUID targets, with `to` only for phone
 * numbers — this was never confirmed against a live send. If Meta
 * rejects `to` holding a BSUID, every one of those call sites needs
 * the same fix, not just this one.
 *
 * `typedAttempt` rewords the text above the button when the customer
 * already tried to TYPE their number and it couldn't be used (missing
 * digits, or several numbers) — so they understand why we're asking
 * again instead of getting the exact same message back.
 *
 * Best-effort: mirrors saveReferralIfPresent — a send failure must
 * not break the main inbound-message flow.
 */
async function sendBsuidContactInfoRequest(
  conversationId: string,
  bsuid: string,
  phoneNumberId: string,
  accessToken: string,
  typedAttempt: TypedPhoneResult['kind'] = 'none'
) {
  try {
    const { messageId } = await sendRequestContactInfo({
      phoneNumberId,
      accessToken,
      // Always a BSUID target by construction — this function only
      // ever fires for a contact that has no phone on file. `recipient`
      // (never `to`) is confirmed as the correct field for this case —
      // see toRecipientTarget's doc comment.
      ...toRecipientTarget({ kind: 'bsuid', value: bsuid }),
      // TODO: not currently configurable per-account/locale. Revisit
      // if accounts need this in their own language.
      bodyText:
        typedAttempt === 'incomplete'
          ? 'Parece que el número está incompleto 🙏 ¿Nos lo envías de nuevo con los 9 dígitos? O presiona el botón para compartirlo.'
          : typedAttempt === 'multiple'
            ? '¿Cuál de esos números es tu WhatsApp? 🙏 Envíanos solo uno, o presiona el botón para compartirlo.'
            : // Same text the bot uses when a handoff waits for the number
              // (lib/ai/awaiting-phone.ts), so that turn needs no second message.
              ASK_PHONE_TEXT,
    })

    const { error: msgErr } = await supabaseAdmin().from('messages').insert({
      conversation_id: conversationId,
      sender_type: 'bot',
      content_type: 'interactive',
      content_text: 'Se solicitó el número de contacto',
      message_id: messageId,
      status: 'sent',
    })
    if (msgErr) {
      console.error('[webhook] Error persisting REQUEST_CONTACT_INFO send:', msgErr)
    }

    await supabaseAdmin()
      .from('conversations')
      .update({
        last_message_text: 'Se solicitó el número de contacto',
        last_message_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      })
      .eq('id', conversationId)
  } catch (err) {
    console.error('[webhook] sendBsuidContactInfoRequest failed:', err)
  }
}

/**
 * If this inbound message is the customer's reply to our own
 * REQUEST_CONTACT_INFO button (a shared contact card with
 * `origin: 'contact_request'`), promote the phone it contains onto
 * the BSUID-only contact record that's still missing one.
 *
 * `origin: 'other'` — an unprompted contact card shared in normal
 * conversation, unrelated to us ever having asked — is deliberately
 * ignored: treating it as this contact's own number would be wrong
 * (it could be anyone's card), and it must not touch BSUID resolution
 * at all, per product decision.
 *
 * Also covers the customer who ignores the button and just TYPES the
 * number as a plain text message ("974 710 551") — see
 * extractTypedPhone for how conservative that match is. Without this
 * the contact stayed phone-less and got asked again on every message.
 *
 * Best-effort: mirrors saveReferralIfPresent — a failure here must
 * not break the main inbound-message flow.
 */
/**
 * Returns the newly-set sanitized phone only when this call actually
 * just promoted it onto a previously phone-less contact — null for
 * every guard/early-return/error path. `contact.phone` passed in stays
 * stale (this only writes the DB row, it doesn't mutate the caller's
 * object), so the caller needs this return value — not `contact.phone`
 * — to learn the number that just became known. Callers use this
 * (alongside ContactOutcome.phoneJustPromoted for the
 * resolveContactRequestReply path above) to know whether a contact's
 * country just became knowable for the first time.
 */
async function promoteBsuidContactPhoneIfRequested(
  message: WhatsAppMessage,
  accountId: string,
  contact: { id: string; phone: string | null }
): Promise<string | null> {
  if (contact.phone) return null

  let sanitized: string | null = null
  if (message.type === 'contacts') {
    const shared = message.contacts?.[0]
    if (!shared || shared.origin !== 'contact_request') return null
    const rawPhone = shared.phones?.[0]?.phone
    if (!rawPhone) return null
    sanitized = normalizePhone(rawPhone)
  } else if (message.type === 'text') {
    sanitized = extractTypedPhone(message.text?.body ?? '')
  }
  if (!sanitized) return null

  try {
    // Don't blindly overwrite: if this number already belongs to a
    // different contact in this account, merging is a judgment call
    // this path doesn't make automatically — log and leave both rows
    // untouched rather than risk conflating two people.
    const collision = await findExistingContact(supabaseAdmin(), accountId, sanitized)
    if (collision && collision.id !== contact.id) {
      console.warn(
        `[webhook] REQUEST_CONTACT_INFO reply phone ${sanitized} already belongs to contact ${collision.id}; not merging into ${contact.id}`
      )
      return null
    }

    const { error } = await supabaseAdmin()
      .from('contacts')
      .update({ phone: sanitized, updated_at: new Date().toISOString() })
      .eq('id', contact.id)

    if (error) {
      if (isUniqueViolation(error)) {
        console.warn(
          `[webhook] REQUEST_CONTACT_INFO reply phone ${sanitized} collided with another contact on write; not merging`
        )
        return null
      }
      console.error('[webhook] Error promoting BSUID contact phone:', error)
      return null
    }
    return sanitized
  } catch (err) {
    console.error('[webhook] promoteBsuidContactPhoneIfRequested failed:', err)
    return null
  }
}

/**
 * Peru-vs-foreign welcome gate, other half: a BSUID contact's phone
 * was unknown on their first message, so the "Bienvenida" flow's own
 * `check_phone_presente` gate (see the Flows builder) fell through to
 * its `absent` branch and ended without sending anything — the native
 * "share your contact" ask (above) was the only prompt. Now that the
 * phone just became known, that flow_run already ended and won't
 * re-evaluate on its own, so this explicitly starts a fresh run of the
 * SAME flow at its entry node — `check_phone_presente` runs again,
 * this time finding a phone, and cascades to the correct Peru/foreign
 * branch on its own.
 *
 * No node_key convention to keep in sync: `entry_node_id` is a real
 * column on `flows`, so renaming nodes inside the flow in the builder
 * can't break this. The only two failure modes below are logged since
 * they'd otherwise strand this lead with no welcome at all, silently.
 */
async function dispatchWelcomeAfterPhoneKnown(
  accountId: string,
  contactId: string,
  conversationId: string
): Promise<boolean> {
  // Shared with Instagram / Messenger (lib/flows/welcome.ts).
  return restartWelcomeAfterPhoneKnown(accountId, contactId, conversationId)
}

/**
 * Root-cause fix for a duplicate-contact/duplicate-conversation bug
 * confirmed against production data (a BSUID-only contact and a
 * phone-only contact for the same person, 42 seconds apart, each with
 * their own conversation that independently replayed the flow's
 * welcome message).
 *
 * The customer's reply to our own REQUEST_CONTACT_INFO button arrives
 * as `type: 'contacts'` with `origin: 'contact_request'` — but Meta
 * populates `message.from` with the customer's REAL phone number on
 * THIS ONE delivery, even though every other message from a
 * username-only sender omits it. `findOrCreateContact` always
 * prioritizes phone over BSUID when a phone is present, so without
 * this special case it resolved a brand-new phone-keyed contact
 * instead of the existing BSUID-keyed one already mid-conversation —
 * `findOrCreateConversation` then opened a second conversation for
 * that new contact, and `promoteBsuidContactPhoneIfRequested` (below)
 * ran too late to help: by then it was being asked to promote the
 * phone onto the WRONG (already-phone-having) contact, so its
 * `contact.phone` guard just no-opped.
 *
 * Resolves + promotes directly onto the ORIGINAL BSUID contact so the
 * caller reuses it (and therefore reuses the same conversation).
 * Returns null for every other case (not this exact reply, no BSUID,
 * no matching contact yet) so the caller falls through to the normal
 * findOrCreateContact(phone, bsuid, name) resolution unchanged.
 */
async function resolveContactRequestReply(
  message: WhatsAppMessage,
  accountId: string,
  senderBsuid: string | null,
): Promise<ContactOutcome | null> {
  if (message.type !== 'contacts' || !senderBsuid) return null
  const shared = message.contacts?.[0]
  if (!shared || shared.origin !== 'contact_request') return null

  const existing = await findExistingContactByBsuid(supabaseAdmin(), accountId, senderBsuid)
  if (!existing) return null // no BSUID contact yet — let the normal path create one

  if (existing.phone) return { contact: existing, wasCreated: false } // already promoted

  const rawPhone = shared.phones?.[0]?.phone
  const sanitized = rawPhone ? normalizePhone(rawPhone) : null
  if (!sanitized) return { contact: existing, wasCreated: false }

  // Same collision guard as promoteBsuidContactPhoneIfRequested: don't
  // blindly attach a phone that already belongs to a different contact.
  const collision = await findExistingContact(supabaseAdmin(), accountId, sanitized)
  if (collision && collision.id !== existing.id) {
    console.warn(
      `[webhook] REQUEST_CONTACT_INFO reply phone ${sanitized} already belongs to contact ${collision.id}; not merging into ${existing.id}`
    )
    return { contact: existing, wasCreated: false }
  }

  const { data: updated, error } = await supabaseAdmin()
    .from('contacts')
    .update({ phone: sanitized, updated_at: new Date().toISOString() })
    .eq('id', existing.id)
    .select()
    .single()

  if (error) {
    if (isUniqueViolation(error)) {
      console.warn(
        `[webhook] REQUEST_CONTACT_INFO reply phone ${sanitized} collided with another contact on write; not merging`
      )
    } else {
      console.error('[webhook] Error promoting BSUID contact phone (pre-resolution):', error)
    }
    return { contact: existing, wasCreated: false }
  }

  return { contact: updated, wasCreated: false, phoneJustPromoted: true }
}

async function processMessage(
  message: WhatsAppMessage,
  contact: { profile: { name: string }; wa_id: string },
  // Tenancy. Resolved from the matched whatsapp_config row; every
  // contact / conversation / message row created downstream is
  // stamped with this so any member of the account can see it.
  accountId: string,
  // Sender-of-record for inserts that need a NOT NULL user_id FK
  // (contacts, conversations). Always the admin who saved the
  // WhatsApp config; the choice is arbitrary post-017 but stable.
  configOwnerUserId: string,
  accessToken: string,
  phoneNumberId: string,
  // whatsapp_config.bsuid_request_contact_info_enabled — see the call
  // site's comment. Only consulted below, at the point that decides
  // whether to proactively send REQUEST_CONTACT_INFO.
  requestContactInfoEnabled: boolean
) {
  const senderPhone = normalizePhone(message.from)
  // Always present per Meta once BSUIDs are live for this account,
  // independent of whether the sender adopted a username — unlike
  // `message.from`, this is never omitted.
  const senderBsuid = message.from_user_id ?? null
  const contactName = contact.profile.name

  // Find or create contact. The REQUEST_CONTACT_INFO reply special case
  // must run FIRST and win — see resolveContactRequestReply's doc
  // comment for why the generic phone-priority path below would
  // otherwise silently fork this contact (and conversation) in two.
  const contactOutcome =
    (await resolveContactRequestReply(message, accountId, senderBsuid)) ??
    (await findOrCreateContact(
      accountId,
      configOwnerUserId,
      senderPhone,
      senderBsuid,
      contactName
    ))
  if (!contactOutcome) return
  const contactRecord = contactOutcome.contact
  // Un cliente real que escribe desde un celular reservado del simulador
  // "Probar bot" nunca debe quedar oculto: se le quita la marca de prueba.
  await desmarcarPruebaSiEntranteReal(supabaseAdmin(), contactRecord)

  // Find or create conversation
  const convResult = await findOrCreateConversation(
    accountId,
    configOwnerUserId,
    contactRecord.id
  )
  if (!convResult) return
  const conversation = convResult.conversation

  // Emit conversation.created as soon as the thread is opened — BEFORE
  // the reaction short-circuit below — so a conversation first opened by
  // a reaction still fires the event, and a subscriber always sees the
  // thread open before its first message.received.
  if (convResult.created) {
    await dispatchWebhookEvent(supabaseAdmin(), accountId, 'conversation.created', {
      conversation_id: conversation.id,
      contact_id: contactRecord.id,
    })
  }

  // CTWA (Click-To-WhatsApp Ads) attribution. Runs regardless of message
  // type / first-message status — Meta can attach `referral` to any
  // inbound message, not only the very first one.
  await saveReferralIfPresent(message, accountId, conversation.id, contactRecord.id)
  await saveFlowFormPayloadIfPresent(message, accountId, configOwnerUserId, contactRecord.id)

  // TODO(product): confirm whether Sagama has Meta's Contact Book
  // enabled (Meta Business Suite → Business settings → Business info).
  // If it is, Meta already reuses phone numbers from prior
  // interactions across the business's numbers/apps, and
  // REQUEST_CONTACT_INFO is only actually needed for genuinely new
  // leads who arrive via username with no prior contact at all —
  // meaning the toggle below could default more conservatively, or
  // this send could be skipped more often, once that's known. Until
  // then this fires whenever the toggle is on, for every brand-new
  // phone-less contact, without checking Contact Book status (no way
  // to query that from the webhook — it's account-level Meta config,
  // not part of any payload we receive).
  //
  // BSUID follow-ups (migration 042) — both best-effort, never block
  // the main inbound flow:
  //   1. Still phone-less contact — if the account opted in, ask them
  //      for their number again on THIS message too. Skipped for a
  //      reaction (nothing to reply to) and for a `contacts` message
  //      (that's the reply we're hoping for — let #2 below process it
  //      first; `contactRecord.phone` here is still the pre-promotion
  //      value, so without this exclusion a contact card arriving
  //      would get asked again in the same breath it was answered).
  //   2. Any inbound `contacts`-type message — if it's the reply to
  //      that exact button (origin: 'contact_request'), promote the
  //      shared phone onto this contact. Same for a plain text message
  //      that is just the number typed out (extractTypedPhone) — and
  //      in that case #1 is skipped too, so we don't ask again for the
  //      number they just gave us.
  // Reclamos (lib/ai/reclamo.ts): esa ruta pide el celular con sus propias
  // palabras; ni botón, ni menú, ni derivación de venta al recibirlo.
  const enReclamo = await reclamoEnCurso(supabaseAdmin(), conversation.id)
  const typedAttempt =
    !contactRecord.phone && message.type === 'text'
      ? classifyTypedPhone(message.text?.body ?? '')
      : null
  // Puede ser un reclamo: el botón espera a que turnoDeReclamo lo confirme.
  let botonCelularPendiente = false
  if (
    !contactRecord.phone &&
    contactRecord.whatsapp_user_id &&
    requestContactInfoEnabled &&
    !enReclamo &&
    typedAttempt?.kind !== 'phone' &&
    message.type !== 'reaction' &&
    message.type !== 'contacts' &&
    // A handoff waiting for the number owns the ask (lib/ai/phone-ask.ts):
    // it answers questions, stays quiet on an "ok" and words the fix —
    // a button on every message would be one ask too many.
    !(await isAwaitingPhoneHandoff(supabaseAdmin(), conversation.id))
  ) {
    if (puedeSerReclamo(message.text?.body ?? '')) {
      botonCelularPendiente = true
    } else {
      await sendBsuidContactInfoRequest(
        conversation.id,
        contactRecord.whatsapp_user_id,
        phoneNumberId,
        accessToken,
        typedAttempt?.kind
      )
    }
  }
  const promotedPhone = await promoteBsuidContactPhoneIfRequested(message, accountId, contactRecord)

  // Sin número de teléfono (ni ahora ni en este mensaje) y sin asesor: al
  // perfil "@" para que no quede "Sin asignar". Solo con DERIVACION_CON_IA,
  // la derivación configurada y el perfil "@" existente
  // (lib/conversations/perfil-sin-numero). "@" cuenta como sin asesor: la
  // IA y los flujos siguen atendiendo y piden el número, y al llegar el
  // número la derivación lo pasa a un asesor real.
  if (
    !contactRecord.phone &&
    !promotedPhone &&
    !contactOutcome.phoneJustPromoted &&
    !conversation.assigned_agent_id &&
    derivacionConfigurada()
  ) {
    await asignarPerfilSinNumero(supabaseAdmin(), { accountId, conversationId: conversation.id })
  }

  // Either promotion path just resolved this contact's country for the
  // first time (resolveContactRequestReply's fast path already set
  // contactRecord.phone; the fallback above returns the phone it just
  // wrote since contactRecord itself is stale) — (re)start the
  // Bienvenida flow now so its phone gate can route correctly. See
  // dispatchWelcomeAfterPhoneKnown's doc comment for why this can't
  // just happen on its own.
  // True when this inbound was just the phone number and it (re)started
  // the welcome — the flow dispatch below must then skip it, or the
  // number itself would be read as an unmatched reply to the menu just
  // sent and get released to the AI assistant.
  // A handoff on hold for this number (lib/ai/awaiting-phone.ts) wins
  // over the welcome: it's completed below, once this message is stored.
  const phoneJustKnown = !enReclamo && Boolean(contactOutcome.phoneJustPromoted || promotedPhone)
  const handoffAwaitingPhone = phoneJustKnown
    ? await isAwaitingPhoneHandoff(supabaseAdmin(), conversation.id)
    : false
  // The handoff already went through without the number (give-up after
  // MAX_PHONE_ASKS): don't replay the welcome — derive it to XLR8 now
  // (lib/derivacion-auto.ts keeps its schedule/queue, quota, strict
  // order, test mode and once-per-conversation rules). Only when the
  // number will really be derived (env set, MODO PRUEBA allows it) —
  // otherwise the welcome restarts as before.
  const derivedFromPhone =
    phoneJustKnown && !handoffAwaitingPhone && numeroSeDerivara(promotedPhone ?? contactRecord.phone)
      ? await loadHandoffDoneWithoutPhone(supabaseAdmin(), conversation.id)
      : false
  if (derivedFromPhone) {
    await appendPhoneAfterHandoffNote(supabaseAdmin(), conversation.id)
    programarDerivacionAuto(supabaseAdmin(), conversation.id)
  }
  const welcomeStartedFromPhone =
    phoneJustKnown && !handoffAwaitingPhone && !derivedFromPhone
      ? await dispatchWelcomeAfterPhoneKnown(accountId, contactRecord.id, conversation.id)
      : false

  // Reactions short-circuit here — they aren't messages. We never insert
  // into `messages`, never bump unread_count, never update last_message_text.
  // Done before parseMessageContent so the media-URL fetch is skipped.
  if (message.type === 'reaction') {
    await handleReaction(message, conversation.id, contactRecord.id)
    return
  }

  // Parse message content based on type
  const { contentText, mediaUrl, mediaType, interactiveReplyId, filename } =
    await parseMessageContent(message, accessToken)

  // Resolve swipe-reply context if present. A missing parent is fine —
  // we just store NULL and the UI renders the message without a quote.
  let replyToInternalId: string | null = null
  // Template the customer is answering, when known — narrows the
  // template_button_reply automation trigger by template name.
  let replyToTemplateName: string | null = null
  if (message.context?.id) {
    // Also reconstructs the template bubble when the parent was a
    // Difusión (never stored in `messages`) or, for a quick-reply tap,
    // a template sent outside the CRM — see lib/whatsapp/template-reply-parent.
    const parent = await resolveReplyParent(supabaseAdmin(), {
      accountId,
      conversationId: conversation.id,
      contextId: message.context.id,
      button: message.type === 'button' && message.button ? message.button : null,
      inboundAt: new Date(parseInt(message.timestamp) * 1000).toISOString(),
    })
    replyToInternalId = parent?.id ?? null
    replyToTemplateName = parent?.templateName ?? null
    if (!replyToInternalId) {
      console.warn(
        '[webhook] reply context parent not found:',
        message.context.id
      )
    }
  }

  // Insert message — field names MUST match the messages table schema
  // (see supabase/migrations/001_initial_schema.sql):
  //   conversation_id, sender_type, content_type, content_text,
  //   media_url, filename, template_name, message_id, status, created_at
  // `mediaType` is intentionally unused — the schema has no media_type
  // column; the MIME type is only used to construct the proxy URL during
  // parseMessageContent. Silence the unused-var warning:
  void mediaType

  // The messages.content_type CHECK constraint (widened in migration 010
  // to add 'interactive' for button/list taps) allows:
  //   text, image, document, audio, video, location, template, interactive
  // Map incoming WhatsApp types that aren't in that list to the closest
  // allowed value so the INSERT doesn't fail with a constraint error.
  const ALLOWED_CONTENT_TYPES = new Set([
    'text', 'image', 'document', 'audio', 'video',
    'location', 'template', 'interactive',
  ])
  const contentType = ALLOWED_CONTENT_TYPES.has(message.type)
    ? message.type
    : message.type === 'sticker'
      ? 'image'   // stickers are images
      : 'text'    // reaction, unknown → text fallback

  // Determine whether this is the contact's very first inbound message
  // BEFORE we insert, so the count is accurate. Covers the case where
  // the contact row already exists (manual add / CSV import) but they've
  // never messaged us before — which new_contact_created wouldn't catch.
  const { count: priorCustomerMsgCount } = await supabaseAdmin()
    .from('messages')
    .select('id', { count: 'exact', head: true })
    .eq('conversation_id', conversation.id)
    .eq('sender_type', 'customer')
  const isFirstInboundMessage = (priorCustomerMsgCount ?? 0) === 0

  const { data: insertedMessage, error: msgError } = await supabaseAdmin()
    .from('messages')
    .insert({
      conversation_id: conversation.id,
      sender_type: 'customer',
      content_type: contentType,
      content_text: contentText,
      media_url: mediaUrl,
      filename,
      message_id: message.id,
      status: 'delivered',
      created_at: new Date(parseInt(message.timestamp) * 1000).toISOString(),
      reply_to_message_id: replyToInternalId,
      // Only populated for content_type='interactive'. Migration 010 added
      // the column; null for every other content_type so existing inserts
      // behave identically.
      interactive_reply_id: interactiveReplyId,
      // Migration 054 — stickers and real photos both land as
      // content_type='image' (see contentType above); this is the only
      // signal that tells them apart. Drives the vision pipeline's
      // sticker exclusion (persistInboundImage below, and
      // buildConversationContext) — never anything else today.
      is_sticker: message.type === 'sticker',
    })
    // Needed to later write messages.transcript back onto this exact row
    // (the audio-transcription path, both dispatchInboundToAiReply and
    // the collect_ai reply path) — every other caller ignores this and
    // behaves as before.
    .select('id')
    .single()

  if (msgError || !insertedMessage) {
    console.error('Error inserting message:', msgError)
    return
  }

  // Meta Conversions API: a tapped button / list row whose option has
  // "Enviar señal a Meta" configured (flows and automations store it on
  // the sent interactive payload). Fire-and-forget, never throws.
  if (interactiveReplyId) {
    void metaCapiOnButtonTap({
      accountId,
      contactId: contactRecord.id,
      conversationId: conversation.id,
      parentMessageId: replyToInternalId,
      replyId: interactiveReplyId,
      at: new Date(parseInt(message.timestamp) * 1000),
    })
  }

  // Native push (FCM) for the assigned agent's phone — best-effort,
  // never blocks the inbound flow. Unassigned conversations don't
  // push to anyone; there's no single "right" recipient for those and
  // paging the whole account for every unassigned inbound is not the
  // behaviour we want (see push-send.ts for the no-op-when-unconfigured
  // contract this relies on).
  if (conversation.assigned_agent_id) {
    const pushBody =
      contentType === 'text' && contentText
        ? contentText
        : PUSH_MEDIA_LABEL[contentType] ?? 'Nuevo mensaje'
    sendPushToUser(conversation.assigned_agent_id, {
      title: contactRecord.name || contactRecord.phone || 'Nuevo mensaje',
      body: pushBody,
      data: { conversationId: conversation.id },
    }).catch((err) => console.error('[webhook] sendPushToUser failed:', err))
  }

  // Shared by both audio-transcription call sites below (dispatchInboundToAiReply
  // and dispatchInboundToFlows) — computed once so the two never drift.
  // Only ever set for an actual audio inbound; every other media type
  // (image/video/sticker/document) leaves it undefined.
  const inboundAudioRef =
    message.type === 'audio' && message.audio?.id
      ? {
          mediaId: message.audio.id,
          mimeType: message.audio.mime_type,
          messageDbId: insertedMessage.id,
        }
      : undefined

  // Persist our own Storage copy of a real inbound photo — never for a
  // sticker (message.type === 'sticker' is deliberately excluded here;
  // see is_sticker above) — so later turns' vision context never needs
  // to touch Meta again (lib/ai/inbound-image.ts). No config gate: this
  // only costs storage/bandwidth, not tokens — reading it into a model
  // request is what piece c/d gates. Awaited, not fire-and-forget — a
  // detached promise inside this route's `after()` can get frozen
  // mid-execution (see the automations dispatch note further below,
  // issues #301/#409), same reason nothing else here is truly detached.
  if (message.type === 'image' && message.image?.id) {
    await persistInboundImage(supabaseAdmin(), {
      accountId,
      image: {
        mediaId: message.image.id,
        mimeType: message.image.mime_type,
        messageDbId: insertedMessage.id,
      },
    })
  }

  // Same for audio, video and documents (migration 070): Meta stops
  // serving a media id after a while, and the inbox would then show the
  // file broken. Private bucket — see lib/whatsapp/inbound-media.ts.
  // Awaited for the same `after()` reason as the photo copy above.
  const otherMedia =
    message.type === 'audio' ? message.audio
    : message.type === 'video' ? message.video
    : message.type === 'document' ? message.document
    : undefined
  if (otherMedia?.id) {
    await persistInboundMedia(supabaseAdmin(), {
      accountId,
      messageDbId: insertedMessage.id,
      mediaId: otherMedia.id,
      mimeType: otherMedia.mime_type,
      filename: message.type === 'document' ? message.document?.filename : null,
    })
  }

  // Update conversation
  const { error: convError } = await supabaseAdmin()
    .from('conversations')
    .update({
      last_message_text: contentText || `[${message.type}]`,
      last_message_at: new Date().toISOString(),
      unread_count: (conversation.unread_count || 0) + 1,
      updated_at: new Date().toISOString(),
    })
    .eq('id', conversation.id)

  if (convError) {
    console.error('Error updating conversation:', convError)
  }

  // A customer writing again re-opens the thread (issue #409). Kept as a
  // separate conditional statement rather than a `status` field on the
  // update above so the write can be gated on the row's CURRENT status in
  // SQL — see the helper for why that matters.
  await reopenClosedConversation(supabaseAdmin(), conversation)

  // If this contact was a recent broadcast recipient, flag the reply
  // so the broadcast's `replied_count` advances (via the aggregate
  // trigger installed in migration 003).
  await flagBroadcastReplyIfAny(accountId, contactRecord.id)

  // Checked on every inbound text message, independent of flow/AI
  // state — see the function's own doc comment for why this can't be
  // left to the collect_ai model to recognize.
  await flagNudgeOptOutIfRequested(
    accountId,
    contactRecord.id,
    conversation.id,
    configOwnerUserId,
    contentText ?? message.text?.body ?? '',
  )

  // ============================================================
  // Flow runner dispatch.
  //
  // If the runner consumes the message (it either advanced an active
  // run or started a new one), we suppress the `new_message_received`
  // + `keyword_match` automation triggers for this inbound. Customer
  // is navigating the bot menu, not sending a fresh trigger word
  // that should fork into automations.
  //
  // The relationship-level triggers (`new_contact_created`,
  // `first_inbound_message`) still fire even when consumed — those
  // are about WHO is messaging, not what they said.
  //
  // Awaited (not fire-and-forget) because we need the `consumed`
  // result before deciding whether to dispatch automations. The
  // runner has its own try/catch and never throws. Accounts with
  // no active flows take the runner's early-exit "no_match" path
  // basically for free (one indexed SELECT for the active run).
  // ============================================================
  // The number a held handoff was waiting for just arrived (and this
  // message is stored, so the advisor brief sees it): hand off now with
  // the normal closing line and 📋 brief. Nothing else answers it.
  const handoffDoneFromPhone = handoffAwaitingPhone
    ? await completeHandoffAwaitingPhone({
        accountId,
        conversationId: conversation.id,
        contactId: contactRecord.id,
        configOwnerUserId,
      })
    : false
  // Reclamo: disculpa y aviso a la ATC; nada más contesta ni deriva este
  // mensaje (ni siquiera Año Nuevo).
  const reclamo =
    !welcomeStartedFromPhone &&
    !handoffDoneFromPhone &&
    !derivedFromPhone &&
    (await turnoDeReclamo(
      supabaseAdmin(),
      {
        accountId,
        userId: configOwnerUserId,
        conversationId: conversation.id,
        contactId: contactRecord.id,
      },
      {
        texto: contentText ?? message.text?.body ?? '',
        esBoton: !!interactiveReplyId || message.type === 'button',
      },
    ))
  if (botonCelularPendiente && !reclamo && contactRecord.whatsapp_user_id) {
    await sendBsuidContactInfoRequest(
      conversation.id,
      contactRecord.whatsapp_user_id,
      phoneNumberId,
      accessToken,
      typedAttempt?.kind
    )
  }
  const phoneMessageConsumed =
    welcomeStartedFromPhone || handoffDoneFromPhone || derivedFromPhone || reclamo

  // Año Nuevo (lib/navidad/envio.ts; se apaga con ANIO_NUEVO_ENVIO=0): del 31 al
  // 4 sus botones se contestan aquí y el resto lo contesta su IA, en lugar
  // del menú, las despedidas y las automatizaciones.
  const navidadBoton =
    !phoneMessageConsumed &&
    (await responderBotonNavidad(
      supabaseAdmin(),
      {
        accountId,
        userId: configOwnerUserId,
        conversationId: conversation.id,
        contactId: contactRecord.id,
      },
      {
        botonId: interactiveReplyId,
        plantilla: replyToTemplateName,
        texto: contentText ?? message.text?.body ?? '',
      },
    ))
  const navidadIa =
    !navidadBoton &&
    !phoneMessageConsumed &&
    (await navidadAtiende(supabaseAdmin(), conversation.id, contactRecord.id))
  const navidad = navidadBoton || navidadIa

  // Template quick-reply buttons (Meta `type: 'button'`) carry no
  // active flow_run and can't match a Flow entry trigger (text/keyword
  // only) — resolved separately, BEFORE the normal flow dispatch, so
  // it can fully own the response and suppress everything else below
  // for this inbound. See handleTemplateButtonReply's own doc comment.
  const templateButtonConsumed =
    !navidad &&
    !reclamo &&
    !handoffDoneFromPhone &&
    message.type === 'button'
      ? await handleTemplateButtonReply(
          accountId,
          contactRecord.id,
          conversation.id,
          configOwnerUserId,
          message.button?.text ?? '',
        )
      : false

  // Template quick-reply tap no hardcoded handler owned: let the
  // account's `template_button_reply` automations answer it. If one
  // matched, it owns the turn — no flow, no other automation, no AI
  // reply on top (same reasoning as templateButtonConsumed above).
  const templateButtonAutomationConsumed =
    !navidad &&
    !templateButtonConsumed &&
    !reclamo &&
    !handoffDoneFromPhone &&
    message.type === 'button' &&
    message.button
      ? (await runAutomationsForTrigger({
          accountId,
          triggerType: 'template_button_reply',
          contactId: contactRecord.id,
          context: {
            message_text: message.button.text ?? '',
            conversation_id: conversation.id,
            template_button: {
              text: message.button.text ?? '',
              payload: message.button.payload,
              template_name: replyToTemplateName,
            },
          },
        }).catch((err) => {
          console.error('[automations] template_button_reply dispatch failed:', err)
          return 0
        })) > 0
      : false

  // Número extranjero que respondió que NO está en Perú al aviso "solo
  // atendemos Perú": despedida única, el bot queda en pausa en ese chat y
  // va a ATC (lib/extranjero-fuera-peru.ts). Ya en pausa: silencio.
  const extranjeroFueraPeru =
    !navidad && !templateButtonConsumed && !phoneMessageConsumed && message.type !== 'reaction'
      ? await routeExtranjeroFueraDePeru({
          accountId,
          userId: configOwnerUserId,
          conversationId: conversation.id,
          contactId: contactRecord.id,
          phone: promotedPhone ?? contactRecord.phone,
          text: contentText ?? message.text?.body ?? '',
          isInteractive: !!interactiveReplyId || message.type === 'button',
        })
      : null

  // A chat this line just transferred out to another Sagama line: no
  // welcome menu — thanks/stickers get a capped farewell, anything else
  // goes to the AI (see lib/line-transfer-outbound.ts). Taps, template
  // buttons and reactions keep their normal handling.
  const outboundTransferRoute =
    !navidad &&
    !extranjeroFueraPeru &&
    !templateButtonConsumed &&
    !phoneMessageConsumed &&
    !interactiveReplyId &&
    message.type !== 'button' &&
    message.type !== 'reaction'
      ? await routeInboundAfterOutboundTransfer({
          db: supabaseAdmin(),
          accountId,
          userId: configOwnerUserId,
          conversationId: conversation.id,
          contactId: contactRecord.id,
          text: contentText ?? message.text?.body ?? '',
          isSticker: message.type === 'sticker',
        })
      : null

  // Contacto que todavía no dijo qué necesita: todo lo que mandó es un
  // sticker, emojis o un "ok/gracias" (lib/conversations/sin-texto-real).
  // No recibe la despedida (routeAcknowledgement lo deja pasar); si viene
  // de un anuncio y aún no se le escribió, recibe la bienvenida del flujo
  // de entrada aunque no sea su primer mensaje. La derivación automática
  // lo espera salvo que venga de un anuncio (más abajo).
  const esSinTextoUtil =
    message.type === 'sticker' ||
    (message.type === 'text' && esTextoSinContenido(message.text?.body))
  const sinTextoReal = esSinTextoUtil
    ? await conversacionSinTextoReal(supabaseAdmin(), conversation.id)
    : false
  const sinTextoVieneDeAnuncio = sinTextoReal
    ? Boolean(message.referral) || (await conversacionVieneDeAnuncio(supabaseAdmin(), conversation.id))
    : false
  const bienvenidaPorAnuncio =
    !isFirstInboundMessage &&
    sinTextoVieneDeAnuncio &&
    !(await negocioEscribioReciente(supabaseAdmin(), conversation.id))

  // Any other chat the bot owns: a plain "gracias" / "ok" / sticker gets
  // a short farewell (at most twice a day), never the welcome menu again
  // (lib/conversations/acknowledgement.ts).
  const acknowledgementRoute =
    !navidad &&
    !extranjeroFueraPeru &&
    !outboundTransferRoute &&
    !templateButtonConsumed &&
    !phoneMessageConsumed &&
    !interactiveReplyId &&
    message.type !== 'button' &&
    message.type !== 'reaction' &&
    // A photo captioned "ok"/"gracias" still has to be looked at.
    message.type !== 'image'
      ? await routeAcknowledgement({
          db: supabaseAdmin(),
          accountId,
          userId: configOwnerUserId,
          conversationId: conversation.id,
          contactId: contactRecord.id,
          text: contentText ?? message.text?.body ?? '',
          isSticker: message.type === 'sticker',
        })
      : null

  const flowResult = navidad || extranjeroFueraPeru || templateButtonConsumed || templateButtonAutomationConsumed || phoneMessageConsumed
    ? { consumed: true as const }
    : outboundTransferRoute
      ? { consumed: outboundTransferRoute === 'acknowledged' }
      : acknowledgementRoute
        ? { consumed: true as const }
        : await dispatchInboundToFlows({
        accountId,
        userId: configOwnerUserId,
        contactId: contactRecord.id,
        conversationId: conversation.id,
        message:
          interactiveReplyId
            ? {
                kind: 'interactive_reply',
                reply_id: interactiveReplyId,
                reply_title: contentText ?? '',
                meta_message_id: message.id,
              }
            : {
                kind: 'text',
                text: contentText ?? message.text?.body ?? '',
                meta_message_id: message.id,
                audio: inboundAudioRef,
                // Mirrors the isImageMessage passed to dispatchInboundToAiReply
                // below — 'sticker' is a distinct message.type from 'image',
                // so this is naturally false for one.
                isImageMessage: message.type === 'image',
              },
        isFirstInboundMessage: isFirstInboundMessage || bienvenidaPorAnuncio,
      })
  const flowConsumed = flowResult.consumed
  // Welcome menu sent for an opening message that already asked
  // something concrete: the assistant still answers it, right after
  // the welcome (the menu's run stays active). See findEntryFlowWithContext.
  const answerAfterWelcome =
    'answer_with_ai' in flowResult && flowResult.answer_with_ai === true

  // Fire any automations that react to this webhook event. All dispatches
  // run here (not earlier) so the contact, conversation, and inbound
  // message all exist before any step — including send_message — runs.
  // Fire-and-forget: a slow or failing automation must not block the
  // webhook's 200 OK response to Meta.
  const inboundText = contentText ?? message.text?.body ?? ''
  const automationTriggers: (
    | 'new_contact_created'
    | 'first_inbound_message'
    | 'new_message_received'
    | 'keyword_match'
    | 'interactive_reply'
  )[] = []
  // Content-level triggers are suppressed when a flow consumed the
  // message — see the comment block above.
  if (!flowConsumed) {
    automationTriggers.push('new_message_received', 'keyword_match')
    // Interactive tap → fire the interactive_reply trigger too (only
    // meaningful when a button/list reply actually arrived). Enables
    // automation-only chained menus; when a Flow owns the menu it will
    // have consumed the reply and this is skipped.
    if (interactiveReplyId) {
      automationTriggers.push('interactive_reply')
    }
  }
  // Derivación automática apenas escribe el cliente (con celular), sin
  // esperar a que responda las preguntas del bot. derivarAuto respeta
  // horario/cola, cupo, MODO PRUEBA y una sola vez por conversación. Un
  // chat que ya tiene asesor no se toca (soloSinAsesor), salvo el perfil
  // "@" de los chats sin número: al llegar el número se deriva. Un número
  // extranjero espera a que el bot termine sus preguntas (se deriva en el
  // traspaso), para que la IA decida bien entre asesor y ATC. Un contacto
  // que solo mandó stickers, emojis u "ok" (sin texto real) y no viene de
  // un anuncio espera: se deriva cuando escriba algo real o mande audio,
  // foto, etc. Si viene de un anuncio se deriva como siempre.
  const telefonoDerivacion = promotedPhone ?? contactRecord.phone
  if (
    !reclamo &&
    !derivedFromPhone &&
    !(sinTextoReal && !sinTextoVieneDeAnuncio) &&
    !esNumeroExtranjero(telefonoDerivacion) &&
    numeroSeDerivara(telefonoDerivacion)
  ) {
    programarDerivacionAuto(supabaseAdmin(), conversation.id, { soloSinAsesor: true })
  }
  // Número extranjero sin asesor (o enviado a ATC por ser extranjero): si
  // ya confirmó que su pedido es para Perú, se deriva ya a un asesor.
  // Solo mensajes con texto (la IA no revisa stickers ni fotos sin texto).
  if (
    !reclamo &&
    !derivedFromPhone &&
    extranjeroFueraPeru !== 'despedida' &&
    inboundText.trim() !== '' &&
    esNumeroExtranjero(telefonoDerivacion) &&
    numeroSeDerivara(telefonoDerivacion)
  ) {
    programarDerivacionExtranjero(supabaseAdmin(), conversation.id)
  }
  // new_contact_created fires only when the webhook just auto-created the
  // contact row. first_inbound_message fires whenever this is the contact's
  // first-ever customer-sent message — a superset that also catches
  // manually-imported contacts sending for the first time. We dispatch both
  // so users can pick whichever semantic they want; an automation that
  // listens to only one trigger runs only when that trigger matches.
  if (contactOutcome.wasCreated) automationTriggers.unshift('new_contact_created')
  if (isFirstInboundMessage && !reclamo) automationTriggers.unshift('first_inbound_message')
  // Awaited — not fire-and-forget. We're inside the route's `after()`
  // block, which only keeps the function alive for promises it can see, so
  // a detached dispatch can be frozen part-way through: the log row is
  // inserted, then the steps never run. That is issue #301's failure mode
  // recurring one level down, and it's what issue #409 reported as runs
  // logging zero steps. `runAutomationsForTrigger` owns its own try/catch
  // and never throws; the `.catch` is belt-and-braces so one trigger
  // type's failure can't skip the rest of the loop.
  for (const triggerType of automationTriggers) {
    await runAutomationsForTrigger({
      accountId,
      triggerType,
      contactId: contactRecord.id,
      context: {
        message_text: inboundText,
        conversation_id: conversation.id,
        // Only set on interactive taps; drives the interactive_reply
        // trigger's exact-id match.
        interactive_reply_id: interactiveReplyId ?? undefined,
      },
    }).catch((err) => console.error('[automations] dispatch failed:', err))
  }

  // AI auto-reply. Runs only for plain-text inbound the deterministic
  // flow runner did NOT consume (flows win over the LLM), and only when
  // the account has enabled it. Awaited inside `after()` (same reason as
  // the webhook dispatch below); `dispatchInboundToAiReply` owns its
  // eligibility gates + try/catch and never throws.
  //
  // Media types (image/video/audio/sticker/document) still dispatch —
  // isTextMessage:false — so dispatchInboundToAiReply's own gates
  // (config, competing automation, assigned agent, cap) decide whether
  // it's eligible at all before it sends the fixed "text only" nudge.
  // Checked on message.type, not on inboundText being non-empty: a
  // caption on a photo/video/document must NOT be treated as usable
  // chat text (buildConversationContext filters non-text content_types
  // out entirely, so the model would never actually see it).
  // Note: no `!interactiveReplyId` exclusion here — a button/list tap
  // that no flow consumed (its flow_run already ended, e.g. via
  // handoff, before the tap arrived) used to fall into a gap where
  // NEITHER Flows nor the AI assistant ever answered it: Flows had
  // nothing active to match it against, and this call was skipped
  // outright because it looked like a tap. `contentText` already holds
  // the tapped option's human-readable title (e.g. "🖼️ Catálogo
  // digital") — same as any other inbound text — so it flows through
  // the normal isTextMessage:true path below. buildConversationContext
  // (lib/ai/context.ts) was widened to include content_type='interactive'
  // rows so the model actually sees what was tapped, not just older
  // text around it.
  const isNonTextMedia = NON_TEXT_AUTO_REPLY_MEDIA_TYPES.has(message.type)
  if ((!flowConsumed || answerAfterWelcome || navidadIa) && (isNonTextMedia || inboundText.trim())) {
    await dispatchInboundToAiReply({
      accountId,
      conversationId: conversation.id,
      contactId: contactRecord.id,
      configOwnerUserId,
      isTextMessage: !isNonTextMedia,
      // Only audio carries this — the sole signal dispatchInboundToAiReply
      // uses to attempt transcription instead of the fixed "text only"
      // nudge. Every other non-text media type leaves it undefined.
      audio: inboundAudioRef,
      // 'sticker' is a distinct message.type from 'image' in Meta's
      // payload, so this is naturally false for a sticker — no extra
      // check needed here (is_sticker, piece b, is a separate DB-row-
      // level distinction for when both already share content_type=
      // 'image' in storage).
      isImageMessage: message.type === 'image',
    })
  }

  // Chat enviado a ATC por spam u otro tema (p. ej. audios en silencio que
  // Whisper "transcribió" como subtítulos): si dentro de 30 min el cliente
  // manda contenido real, se reclasifica una sola vez y, si es lead, se
  // deriva a un asesor. Va después de la IA para reutilizar la
  // transcripción que ya hizo.
  if (
    !derivedFromPhone &&
    (inboundText.trim() !== '' || inboundAudioRef) &&
    numeroSeDerivara(promotedPhone ?? contactRecord.phone)
  ) {
    programarReclasificacionAtc(supabaseAdmin(), conversation.id, {
      accountId,
      texto: inboundText,
      audio: inboundAudioRef,
    })
  }

  // message.received webhook (public API). Awaited — not fire-and-forget
  // — because we're inside the route's `after()` block, which only keeps
  // the function alive for promises it can see; a detached promise could
  // be frozen before it delivers. `dispatchWebhookEvent` early-exits
  // when the account has no matching endpoint and never throws.
  // (conversation.created is emitted earlier, right after the thread is
  // opened.)
  await dispatchWebhookEvent(supabaseAdmin(), accountId, 'message.received', {
    conversation_id: conversation.id,
    contact_id: contactRecord.id,
    whatsapp_message_id: message.id,
    content_type: contentType,
    text: contentText,
  })
}

async function parseMessageContent(
  message: WhatsAppMessage,
  accessToken: string
): Promise<{
  contentText: string | null
  mediaUrl: string | null
  mediaType: string | null
  /**
   * For interactive button / list replies: the stable id of the tapped
   * option (whatever we put on the button when sending). Used by the
   * Flows engine to advance the per-contact run; persisted to
   * `messages.interactive_reply_id` so the inbox bubble can render the
   * tap with the right affordance. Null for everything else.
   */
  interactiveReplyId: string | null
  /** Document-only: the filename Meta reported, kept separate from
   *  contentText (the caption) so the inbox's document card can show a
   *  short filename instead of falling back to a long caption. */
  filename: string | null
}> {
  // getMediaUrl signature is (mediaId, accessToken) — earlier code had
  // the args swapped, so every verification hit an invalid Meta URL and
  // fell through to the catch block, leaving mediaUrl as null. That's
  // why images showed up as empty bubbles in the inbox.
  const verifyAndBuildUrl = async (
    mediaId: string
  ): Promise<string | null> => {
    try {
      await getMediaUrl({ mediaId, accessToken })
      return `/api/whatsapp/media/${mediaId}`
    } catch (error) {
      console.error(
        `Failed to verify media ${mediaId} with Meta:`,
        error instanceof Error ? error.message : error
      )
      return null
    }
  }

  // Default shape — each case overrides only the fields it cares about.
  // Keeps the new `interactiveReplyId` field DRY across every return site.
  const empty = {
    contentText: null,
    mediaUrl: null,
    mediaType: null,
    interactiveReplyId: null,
    filename: null,
  }

  switch (message.type) {
    case 'text':
      return { ...empty, contentText: message.text?.body || null }

    case 'image':
      if (message.image?.id) {
        return {
          ...empty,
          contentText: message.image.caption || null,
          mediaUrl: await verifyAndBuildUrl(message.image.id),
          mediaType: message.image.mime_type,
        }
      }
      return empty

    case 'video':
      if (message.video?.id) {
        return {
          ...empty,
          contentText: message.video.caption || null,
          mediaUrl: await verifyAndBuildUrl(message.video.id),
          mediaType: message.video.mime_type,
        }
      }
      return empty

    case 'document':
      if (message.document?.id) {
        return {
          ...empty,
          // Split from filename (below) — content_text is now the real
          // caption only, or null. A document with no caption now falls
          // back to `[document]` for conversations.last_message_text,
          // same as image/video/audio already do — previously document
          // was the one type using its filename as a pseudo-caption.
          contentText: message.document.caption || null,
          filename: message.document.filename || null,
          mediaUrl: await verifyAndBuildUrl(message.document.id),
          mediaType: message.document.mime_type,
        }
      }
      return empty

    case 'audio':
      if (message.audio?.id) {
        return {
          ...empty,
          mediaUrl: await verifyAndBuildUrl(message.audio.id),
          mediaType: message.audio.mime_type,
        }
      }
      return empty

    case 'sticker':
      // Stickers are images under the hood. Treat them as such so the
      // MessageBubble renders the <img>. The caller maps the DB
      // content_type to 'image' for the CHECK constraint.
      if (message.sticker?.id) {
        return {
          ...empty,
          mediaUrl: await verifyAndBuildUrl(message.sticker.id),
          mediaType: message.sticker.mime_type,
        }
      }
      return empty

    case 'location':
      if (message.location) {
        const loc = message.location
        const locationText = [loc.name, loc.address, `${loc.latitude},${loc.longitude}`]
          .filter(Boolean)
          .join(' - ')
        return { ...empty, contentText: locationText }
      }
      return empty

    case 'reaction':
      return { ...empty, contentText: message.reaction?.emoji || null }

    case 'button':
      // Quick-reply tap on a TEMPLATE message (not an interactive
      // message we built via send_buttons/send_list — those are
      // `type: 'interactive'`, handled below). Store the real button
      // text as contentText so the inbox bubble renders it legibly —
      // previously this fell to `default` below and stored the literal
      // string "[Unsupported message type: button]". No
      // interactiveReplyId: routing for these is handled separately,
      // in the caller (handleTemplateButtonReply), by matching this
      // text — there's no stable id to key off the way
      // interactive.button_reply.id provides.
      return { ...empty, contentText: message.button?.text || null }

    case 'interactive': {
      // The customer tapped a reply button or a list row on a message
      // we previously sent. Meta delivers `interactive.button_reply` for
      // 3-button messages and `interactive.list_reply` for list messages.
      // Use the human-readable title as contentText so the inbox bubble
      // renders the tap legibly ("Existing customer"), and stash the
      // stable id separately so the Flows engine can route on it.
      const reply =
        message.interactive?.button_reply ?? message.interactive?.list_reply
      if (reply?.id) {
        return {
          ...empty,
          contentText: reply.title || reply.id,
          interactiveReplyId: reply.id,
        }
      }
      const callPermission = message.interactive?.call_permission_reply
      if (callPermission) {
        return {
          ...empty,
          contentText:
            callPermission.response === 'accept'
              ? '📞 El cliente aceptó recibir llamadas de este número.'
              : '📞 El cliente rechazó recibir llamadas de este número.',
        }
      }
      if (message.interactive?.nfm_reply) {
        return {
          ...empty,
          contentText: `📝 El cliente envió un formulario:\n${formatFlowFormReply(message.interactive.nfm_reply)}`,
        }
      }
      // Any other interactive subtype: keep the raw payload in the logs
      // so the next one can be identified and handled.
      console.warn('[webhook] unhandled interactive reply:', JSON.stringify(message.interactive))
      return {
        ...empty,
        contentText: `⚠️ El cliente respondió a un botón que el CRM no reconoce (${message.interactive?.type ?? 'desconocido'}).`,
      }
    }

    case 'unsupported': {
      // Meta withholds the content itself — nothing to recover, so tell
      // the agent what it likely was and what to do about it.
      console.warn('[webhook] unsupported message:', JSON.stringify({ unsupported: message.unsupported, errors: message.errors }))
      const kind = UNSUPPORTED_KIND_LABEL[message.unsupported?.type ?? '']
      return {
        ...empty,
        contentText: kind
          ? `⚠️ El cliente envió ${kind}, que WhatsApp no permite ver aquí. Pídele que lo reenvíe.`
          : '⚠️ El cliente envió un mensaje que WhatsApp no permite ver aquí (por ejemplo una foto de "ver una vez", una encuesta o un video circular). Pídele que lo reenvíe.',
      }
    }

    case 'contacts': {
      // Previously fell to `default` and stored the literal string
      // "[Unsupported message type: contacts]" — this is what a customer
      // sees in the inbox after replying to our own REQUEST_CONTACT_INFO
      // button (or sharing a card unprompted). The actual merge of the
      // shared phone onto a BSUID contact happens elsewhere
      // (resolveContactRequestReply / promoteBsuidContactPhoneIfRequested)
      // — this only makes the message bubble itself legible.
      const shared = message.contacts?.[0]
      const name = shared?.name?.formatted_name
      const phone = shared?.phones?.[0]?.phone
      const label = [name, phone].filter(Boolean).join(' · ')
      return { ...empty, contentText: `📇 ${label || 'Contacto compartido'}` }
    }

    default:
      return {
        ...empty,
        contentText: `[Unsupported message type: ${message.type}]`,
      }
  }
}

/** Spanish label for the kinds Meta names in `unsupported.type`; unknown kinds fall back to a generic text. */
const UNSUPPORTED_KIND_LABEL: Record<string, string> = {
  view_once: 'una foto o video de "ver una vez"',
  poll: 'una encuesta',
  video_note: 'un video circular',
  event: 'una invitación a un evento',
  edit: 'una edición de un mensaje anterior',
}

/** "campo: valor" lines from a WhatsApp Flows form submission; falls back to the raw body. */
function formatFlowFormReply(reply: { body?: string; response_json?: string }): string {
  try {
    const fields = JSON.parse(reply.response_json ?? '{}') as Record<string, unknown>
    const lines = Object.entries(fields)
      .filter(([k]) => k !== 'flow_token')
      .map(([k, v]) => `• ${k}: ${typeof v === 'string' ? v : JSON.stringify(v)}`)
    if (lines.length) return lines.join('\n')
  } catch {
    // Malformed JSON — fall through to the body.
  }
  return reply.body || '(sin datos)'
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type ContactRow = any

interface ContactOutcome {
  contact: ContactRow
  /** True when this call created the row; drives new_contact_created
   *  automation dispatch in processMessage. */
  wasCreated: boolean
  /** True only when THIS call is what just set `contact.phone` on a
   *  previously phone-less (BSUID-only) contact — never true for a
   *  contact that already had a phone coming in. Drives the
   *  Peru-vs-foreign welcome dispatch in processMessage (see the
   *  `phoneJustPromoted` handling below `promoteBsuidContactPhoneIfRequested`). */
  phoneJustPromoted?: boolean
}

async function findOrCreateContact(
  accountId: string,
  configOwnerUserId: string,
  phone: string,
  // BSUID (business-scoped user id, migration 042) — only consulted
  // when `phone` is empty. Null on any config saved/matched before
  // BSUIDs existed, or on the (per Meta, shouldn't-happen) case where
  // a message carries neither.
  bsuid: string | null,
  name: string
): Promise<ContactOutcome | null> {
  if (phone) {
    return findOrCreateContactByPhone(accountId, configOwnerUserId, phone, name)
  }

  // No phone on this message — a username/BSUID-only sender. This
  // always creates/resolves a contact by BSUID, unconditionally: a
  // lead who messages in without a known phone number must land in
  // the inbox exactly like any other conversation — that's the whole
  // point of supporting CTWA/username leads. Whether we additionally
  // *prompt* them for their number via the REQUEST_CONTACT_INFO button
  // is a separate, narrower decision
  // (whatsapp_config.bsuid_request_contact_info_enabled) made at send
  // time, not here — see plan step 7 (not yet implemented).
  //
  // Before migration 042, `phone` was NOT NULL and this branch didn't
  // exist: normalizePhone(undefined) produces '', findExistingContact
  // already treats '' as "no phone" and returns null immediately
  // without querying, so every such inbound message fell through to
  // an INSERT with phone: '' — a distinct duplicate contact on every
  // message from the same sender. Routing through
  // findOrCreateContactByBsuid instead of that old path is what fixes
  // it, not any toggle.
  if (!bsuid) {
    // Per Meta's BSUID contract this shouldn't happen — from_user_id
    // is always present once BSUIDs are live. Defensive-only: without
    // a phone or a BSUID there's no stable identifier to key a contact
    // on, so the message is dropped rather than creating garbage.
    console.error(
      '[webhook] inbound message has neither a phone number nor a BSUID — dropping it',
    )
    return null
  }

  return findOrCreateContactByBsuid(accountId, configOwnerUserId, bsuid, name)
}

async function findOrCreateContactByPhone(
  accountId: string,
  configOwnerUserId: string,
  phone: string,
  name: string
): Promise<ContactOutcome | null> {
  // Find an existing contact for this account by phone. The shared
  // helper pre-filters in SQL by the last-8-digit suffix (so we don't
  // pull every contact on every inbound message) then applies the
  // strict `phonesMatch` in JS on the small candidate set. The same
  // helper backs the manual contact form and CSV import, so all three
  // paths agree on what "same number" means (issue #212).
  const existingContact = await findExistingContact(
    supabaseAdmin(),
    accountId,
    phone,
  )

  if (existingContact) {
    // The profile name never replaces one already set (see auto-name.ts)
    if (shouldAutoName(existingContact, name)) {
      await supabaseAdmin()
        .from('contacts')
        .update({ name, updated_at: new Date().toISOString() })
        .eq('id', existingContact.id)
    }
    return { contact: existingContact, wasCreated: false }
  }

  // Create new contact. account_id is the tenancy column;
  // user_id is the NOT NULL FK audit column (no inbound message
  // has a single "user who created" it — we attribute to the
  // WhatsApp config owner as a stable default).
  const { data: newContact, error: createError } = await supabaseAdmin()
    .from('contacts')
    .insert({
      account_id: accountId,
      user_id: configOwnerUserId,
      phone,
      name: name || phone,
    })
    .select()
    .single()

  if (createError) {
    // Lost a race: a concurrent inbound delivery (or another path)
    // created this contact between our lookup and insert, and the
    // unique index (migration 022) rejected the duplicate. Re-resolve
    // the existing row instead of dropping the message.
    if (isUniqueViolation(createError)) {
      const raced = await findExistingContact(supabaseAdmin(), accountId, phone)
      if (raced) return { contact: raced, wasCreated: false }
    }
    console.error('Error creating contact:', createError)
    return null
  }

  return { contact: newContact, wasCreated: true }
}

async function findOrCreateContactByBsuid(
  accountId: string,
  configOwnerUserId: string,
  bsuid: string,
  name: string
): Promise<ContactOutcome | null> {
  // Mirrors findOrCreateContactByPhone above, keyed on the unique
  // (account_id, whatsapp_user_id) index (migration 042) instead of
  // phone. BSUIDs have no formatting variants, so the lookup is a
  // plain equality match — no suffix-prefilter/phonesMatch dance
  // needed.
  const existingContact = await findExistingContactByBsuid(
    supabaseAdmin(),
    accountId,
    bsuid,
  )

  if (existingContact) {
    if (shouldAutoName(existingContact, name)) {
      await supabaseAdmin()
        .from('contacts')
        .update({ name, updated_at: new Date().toISOString() })
        .eq('id', existingContact.id)
    }
    return { contact: existingContact, wasCreated: false }
  }

  const { data: newContact, error: createError } = await supabaseAdmin()
    .from('contacts')
    .insert({
      account_id: accountId,
      user_id: configOwnerUserId,
      phone: null,
      whatsapp_user_id: bsuid,
      name: name || bsuid,
    })
    .select()
    .single()

  if (createError) {
    if (isUniqueViolation(createError)) {
      const raced = await findExistingContactByBsuid(supabaseAdmin(), accountId, bsuid)
      if (raced) return { contact: raced, wasCreated: false }
    }
    console.error('Error creating BSUID contact:', createError)
    return null
  }

  return { contact: newContact, wasCreated: true }
}

async function findOrCreateConversation(
  accountId: string,
  configOwnerUserId: string,
  contactId: string,
) {
  // Look for an existing conversation in this account, oldest-first.
  //
  // We deliberately do NOT use `.single()` here. `.single()` errors on
  // *both* 0 rows and ≥2 rows, and the old code treated any error as
  // "none found" and inserted a new row. So once two conversations
  // existed for a contact (from a race — Meta retries a delivery, or a
  // batch fans out to concurrent runs), every subsequent inbound
  // message errored on the lookup and created yet another conversation,
  // snowballing into a wall of duplicate chats (issue #363).
  //
  // Ordering oldest-first and taking one row makes the lookup resolve to
  // the same canonical survivor the dedup migration (036) keeps, so any
  // pre-existing duplicates converge instead of compounding.
  const { data: existingRows, error: findError } = await supabaseAdmin()
    .from('conversations')
    .select('*')
    .eq('account_id', accountId)
    .eq('contact_id', contactId)
    .order('created_at', { ascending: true })
    .limit(1)

  if (findError) {
    console.error('Error finding conversation:', findError)
    return null
  }

  if (existingRows && existingRows.length > 0) {
    return { conversation: existingRows[0], created: false }
  }

  // Create new conversation. Same tenancy + audit split as
  // findOrCreateContact above.
  const { data: newConv, error: createError } = await supabaseAdmin()
    .from('conversations')
    .insert({
      account_id: accountId,
      user_id: configOwnerUserId,
      contact_id: contactId,
    })
    .select()
    .single()

  if (createError) {
    // Lost a race: a concurrent inbound delivery created the
    // conversation between our lookup and insert, and the unique index
    // (migration 036) rejected the duplicate. Re-resolve the winning
    // row instead of dropping the message — mirrors findOrCreateContact.
    if (isUniqueViolation(createError)) {
      const { data: raced } = await supabaseAdmin()
        .from('conversations')
        .select('*')
        .eq('account_id', accountId)
        .eq('contact_id', contactId)
        .order('created_at', { ascending: true })
        .limit(1)
      if (raced && raced.length > 0) {
        return { conversation: raced[0], created: false }
      }
    }
    console.error('Error creating conversation:', createError)
    return null
  }

  return { conversation: newConv, created: true }
}
