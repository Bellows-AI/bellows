-- One-time sign-up invites (docs/api.md). On a board with INVITE_REQUEST_URL set, a GitHub account that is new here
-- signs in only with one. The first sign-in presenting the link binds it to that account; the row stays, so the
-- account is let back in while it is still installing the GitHub App. Only the token's hash is stored.
create table if not exists signup_invite (
    token_hash bytea primary key,
    created_by uuid references app_user (id) on delete set null,
    created_at timestamptz not null default now(),
    expires_at timestamptz not null,
    github_user_id bigint
);

create index if not exists signup_invite_github_user_id on signup_invite (github_user_id);
