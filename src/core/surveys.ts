/**
 * The survey companies BOLT can show paid surveys from. A member answers the company directly on its own
 * survey wall; BOLT gives each company a different random id for the member and nothing else, and is paid per
 * finished survey through a signed callback.
 *
 * Who may see which company follows two rules, and the stricter one wins:
 *  - Dutch law and the research industry's code: from 16 a young person can consent to online research
 *    themselves; under 16 a parent has to (GDPR art. 8, UAVG art. 5, Gedragscode Data & Insights Network 2023
 *    art. 7.3).
 *  - The company's own minimum age, from its own terms (the sources are in the README).
 */
export const SURVEY_PROVIDERS = ['bitlabs', 'tapresearch', 'theoremreach', 'inbrain'] as const;
export type SurveyProvider = (typeof SURVEY_PROVIDERS)[number];

/** The youngest age anyone can take surveys at, whatever a company allows: the Dutch age of consent. */
export const SURVEY_LEGAL_MIN_AGE = 16;

export interface SurveyCompany {
  /** The name members see before they open its surveys. */
  name: string;
  /** The company's own minimum age for the Netherlands, or the age BOLT uses until the company has confirmed one. */
  minAge: number;
  /**
   * How the company deletes what it holds about a member: through its API (BOLT does it), or on request
   * (staff forward the request; the console lists what to send).
   */
  deletion: 'api' | 'request';
}

export const SURVEY_COMPANIES: Record<SurveyProvider, SurveyCompany> = {
  // Prodege's terms: 13, or the higher minimum the law sets where the member lives. 16 in the Netherlands.
  bitlabs: { name: 'BitLabs', minAge: 16, deletion: 'api' },
  // Its FAQ: "We do not allow children under 16 years old to use our service."
  tapresearch: { name: 'TapResearch', minAge: 16, deletion: 'request' },
  // Privacy policy: not for under-16s outside the United States, and under 18 only "with the permission and in
  // the presence of a parent or guardian". BOLT can't check that a parent is present, so: adults only.
  theoremreach: { name: 'TheoremReach', minAge: 18, deletion: 'request' },
  // No minimum age found in inBrain's public documents: adults only until inBrain confirms a lower one in writing.
  inbrain: { name: 'inBrain', minAge: 18, deletion: 'request' },
};

export function isSurveyProvider(value: string): value is SurveyProvider {
  return (SURVEY_PROVIDERS as readonly string[]).includes(value);
}
