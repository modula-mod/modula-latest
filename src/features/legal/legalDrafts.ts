/**
 * The legal texts live in @modula/greenfield-contracts (legal-policy) so
 * the app screens and the public policy changelog API serve one identical
 * source. This module only re-exports them for the existing screens.
 */
export {
  LEGAL_CONTACT,
  PRIVACY_DRAFT,
  TERMS_DRAFT,
  type LegalDocument,
  type LegalSection,
} from '@modula/greenfield-contracts'
