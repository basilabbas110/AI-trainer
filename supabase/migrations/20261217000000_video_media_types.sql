-- The video worker also stores a thumbnail (JPEG) and the pose track (JSON) next to each video.
update storage.buckets
   set allowed_mime_types = array['video/mp4','video/quicktime','video/3gpp','video/webm','image/jpeg','application/json']
 where id = 'client-videos';
