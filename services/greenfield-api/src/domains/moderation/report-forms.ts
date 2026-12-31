import type {ReportFormDto, ReportFormSubmission} from '@modula/api-contracts'

/**
 * Find 837, narrow no-migration slice: typed intake for the safety reports
 * that already exist. The server owns one versioned form per existing
 * report category, serves it so clients never hard-code a drifting copy,
 * and re-validates every submitted answer against that same schema before
 * the report row is written. Answers are stored with the report (see
 * ModerationRepository) and read back by the reporter and the moderation
 * queue, which can now be filtered by category, so a typed report arrives
 * already sorted instead of as undifferentiated free text.
 *
 * Deliberately not here, and not claimed: Forge/community choosers (fault,
 * accessibility, request, listing correction), contribution/version/platform
 * pre-fill, attachment uploads or scanning, and a separate private security
 * report route. Those need their own records and routes; the forms response
 * names them unavailable rather than dressing this slice up as them.
 * Free-text details and evidence references keep their existing contract.
 */
export const REPORT_FORM_VERSION = 1

export const REPORT_FORM_UNAVAILABLE = [
  'forge-and-community-report-forms',
  'contribution-version-platform-prefill',
  'attachment-uploads',
  'private-security-report-route',
] as const

const choice = (id: string, label: string, guidance: string, values: [string, string][], required = true) => ({
  id,
  label,
  guidance,
  type: 'choice' as const,
  required,
  choices: values.map(([value, choiceLabel]) => ({value, label: choiceLabel})),
})

const FORMS: ReportFormDto[] = [
  {
    category: 'spam',
    version: REPORT_FORM_VERSION,
    title: 'Spam',
    guidance: 'Tell us what kind of spam this is. You do not need to copy the content into the report.',
    fields: [
      choice('kind', 'Kind of spam', 'Pick the closest match.', [
        ['unsolicited-promotion', 'Unsolicited promotion'],
        ['scam', 'Scam or deceptive offer'],
        ['fake-engagement', 'Fake engagement'],
        ['repetitive', 'Repetitive posting'],
        ['other', 'Something else'],
      ]),
      {id: 'seenRepeatedly', label: 'Seen more than once', guidance: 'Have you seen this from the same source before?', type: 'boolean', required: false},
    ],
  },
  {
    category: 'harassment',
    version: REPORT_FORM_VERSION,
    title: 'Harassment',
    guidance: 'Tell us who this is directed at. Blocking the account does not cancel this report.',
    fields: [
      choice('kind', 'Kind of harassment', 'Pick the closest match.', [
        ['targeted-abuse', 'Targeted abuse'],
        ['threats', 'Threats'],
        ['unwanted-contact', 'Unwanted contact'],
        ['hate', 'Hate directed at a group'],
        ['other', 'Something else'],
      ]),
      choice('directedAt', 'Directed at', 'Who is this aimed at?', [
        ['me', 'Me'],
        ['someone-else', 'Someone else'],
        ['group', 'A group'],
      ]),
      {id: 'ongoing', label: 'Still happening', guidance: 'Is this continuing now?', type: 'boolean', required: false},
    ],
  },
  {
    category: 'impersonation',
    version: REPORT_FORM_VERSION,
    title: 'Impersonation',
    guidance: 'Tell us who is being impersonated. Never send passwords or identity documents in a report.',
    fields: [
      choice('impersonated', 'Impersonating', 'Who does this claim to be?', [
        ['me', 'Me'],
        ['someone-else', 'Someone else'],
        ['organisation', 'An organisation'],
      ]),
      {id: 'askingForMoneyOrCodes', label: 'Asking for money or codes', guidance: 'Is it asking anyone for money, passwords or sign-in codes?', type: 'boolean', required: false},
    ],
  },
  {
    category: 'illegal-content',
    version: REPORT_FORM_VERSION,
    title: 'Illegal content',
    guidance: 'Pick the closest match. Do not download or forward the content to report it.',
    fields: [
      choice('kind', 'Kind of content', 'Pick the closest match.', [
        ['violence', 'Violence'],
        ['sexual-content', 'Sexual content'],
        ['regulated-goods', 'Regulated goods'],
        ['fraud', 'Fraud'],
        ['other', 'Something else'],
      ]),
    ],
  },
  {
    category: 'privacy',
    version: REPORT_FORM_VERSION,
    title: 'Privacy',
    guidance: 'Tell us what was shared. Do not repeat the private information in the report.',
    fields: [
      choice('kind', 'What was shared', 'Pick the closest match.', [
        ['personal-data', 'Personal data'],
        ['private-media', 'Private media'],
        ['location', 'Location'],
        ['other', 'Something else'],
      ]),
      {id: 'aboutReporter', label: 'About you', guidance: 'Is the information about you?', type: 'boolean', required: true},
    ],
  },
  {
    category: 'other',
    version: REPORT_FORM_VERSION,
    title: 'Something else',
    guidance: 'A short summary is required so this report can be sorted.',
    fields: [
      {id: 'summary', label: 'Summary', guidance: 'What is wrong, in one or two sentences?', type: 'text', required: true, maxLength: 500},
    ],
  },
]

export function reportForms(): ReportFormDto[] {
  // A copy, so a caller mutating a response can never mutate the schema
  // the next submission is validated against.
  return structuredClone(FORMS)
}

function invalid(message: string): never {
  throw Object.assign(new Error(message), {code: 'VALIDATION_FAILED'})
}

/**
 * Validate an optional typed submission against the form for the report's
 * own category. Absent stays absent (every existing client keeps working);
 * present must be the current version, carry no unknown field, answer every
 * required field, and use only the schema's choices and types. A form for
 * one category can never be smuggled onto another, because the category
 * selects the schema, not the client.
 */
export function validateReportForm(category: string, raw: unknown): ReportFormSubmission | null {
  if (raw === undefined || raw === null) return null
  if (typeof raw !== 'object' || Array.isArray(raw)) invalid('Invalid report form')
  const form = FORMS.find(item => item.category === category)
  if (!form) invalid('Invalid report category')
  const input = raw as Record<string, unknown>
  if (Object.keys(input).some(key => key !== 'version' && key !== 'answers')) invalid('Unknown report form field')
  if (input.version !== REPORT_FORM_VERSION) invalid('Unsupported report form version')
  if (!input.answers || typeof input.answers !== 'object' || Array.isArray(input.answers)) invalid('Invalid report form answers')
  const submitted = input.answers as Record<string, unknown>
  const known = new Set(form!.fields.map(field => field.id))
  if (Object.keys(submitted).some(key => !known.has(key))) invalid('Unknown report form answer')
  const answers: Record<string, string | boolean> = {}
  for (const field of form!.fields) {
    const value = submitted[field.id]
    if (value === undefined) {
      if (field.required) invalid(`Report form field ${field.id} is required`)
      continue
    }
    if (field.type === 'boolean') {
      if (typeof value !== 'boolean') invalid(`Report form field ${field.id} must be a boolean`)
      answers[field.id] = value as boolean
    } else if (field.type === 'choice') {
      if (typeof value !== 'string' || !field.choices?.some(item => item.value === value)) {
        invalid(`Report form field ${field.id} must be one of the listed choices`)
      }
      answers[field.id] = value as string
    } else {
      const text = typeof value === 'string' ? value.trim() : ''
      if (!text || text.length > (field.maxLength ?? 500)) invalid(`Report form field ${field.id} is invalid`)
      answers[field.id] = text
    }
  }
  return {version: REPORT_FORM_VERSION, answers}
}

/**
 * Read a stored submission back. It was validated against its own schema
 * version at intake, so it is not re-validated against today's schema: a
 * later form version must never erase what a reporter actually answered.
 * Only the stored shape is checked; anything malformed reads as no form.
 */
export function storedReportForm(metadata: unknown): ReportFormSubmission | null {
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return null
  const form = (metadata as Record<string, unknown>).form
  if (!form || typeof form !== 'object' || Array.isArray(form)) return null
  const {version, answers} = form as Record<string, unknown>
  if (!Number.isInteger(version) || (version as number) < 1) return null
  if (!answers || typeof answers !== 'object' || Array.isArray(answers)) return null
  const entries = Object.entries(answers as Record<string, unknown>)
  if (entries.length > 20 || entries.some(([, value]) => typeof value !== 'string' && typeof value !== 'boolean')) return null
  return {version: version as number, answers: Object.fromEntries(entries) as Record<string, string | boolean>}
}
