-- Deliberately fail closed: no client Storage policies or media RPCs yet.
-- A private bucket is only a prerequisite; it does not enable chat media.
begin;
insert into storage.buckets (id, name, public) values
 ('norfold-chat-media', 'norfold-chat-media', false),
 ('norfold-chat-moderation-evidence', 'norfold-chat-moderation-evidence', false);
commit;
