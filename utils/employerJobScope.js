const normalizeEmail = value => String(value || '').trim().toLowerCase();

export function resolveEmployerJobScope({
  callerEmail,
  requestedEmail,
  callerMembership,
  requestedMembership,
  isAdmin = false,
}) {
  const caller = normalizeEmail(callerEmail);
  const requested = normalizeEmail(requestedEmail);
  const callerOwner = normalizeEmail(callerMembership?.employerId);
  const requestedOwner = normalizeEmail(requestedMembership?.employerId);
  const membershipActive = callerMembership?.status === 'active';

  const authorized = isAdmin ||
    (caller === requested && (!callerMembership || membershipActive)) ||
    (membershipActive && callerOwner === requested);

  const isCompanyOwner = isAdmin ||
    !callerMembership ||
    (membershipActive && (
      callerMembership.role === 'Owner' ||
      normalizeEmail(callerMembership.memberEmail) === callerOwner
    ));

  return {
    authorized,
    isCompanyOwner,
    ownerEmail: isAdmin
      ? requestedOwner || requested
      : callerOwner || requestedOwner || requested,
  };
}
