// Appended to a fixture repository's .git/config: the identity costs no Git process, and
// commits skip background maintenance, which would start another Git process each time.
export const REPOSITORY_CONFIG = "[user]\n\tname = Fixture\n\temail = fixture@invalid.example\n[maintenance]\n\tauto = false\n"
