export const SKIP_CERTIFICATE_CHECK = "--skip-certificate-check";

// matched as a whole argument, so a negative number stays a positional
export const toolArguments = (): { positionals: string[]; verify: boolean } => {
  const given = process.argv.slice(2);
  return {
    positionals: given.filter((argument) => argument !== SKIP_CERTIFICATE_CHECK),
    verify: !given.includes(SKIP_CERTIFICATE_CHECK)
  };
};
