-- MANUAL paketler (paylaşımlı, VPS, VDS, alan adı — 13 kayıt) henüz
-- gerçekten sağlanamıyor: sipariş alındığında elle işlenmesi gerekiyor
-- ama bunu yapacak bir operasyon hattı yok. Buna rağmen hepsi `active =
-- true` ile açılmıştı, yani yönetim panelinde "Yayında" görünüyorlardı —
-- oysa gerçekte "yakında".
--
-- CONTAINER paketler (Coolify ile otomatik kuruluyor) dokunulmadan
-- kalıyor: onlar gerçekten satılabilir durumda.
-- `updated_at = created_at` koşulu bilinçli: bu satır hiç düzenlenmemiş
-- demektir. Bir yönetici ileride bir MANUAL paketi panelden gerçekten
-- yayına alırsa (admin_update_plan çağrılır, updated_at ileri gider), bu
-- migration bir SONRAKİ `db:migrate` çalışmasında o kararı GERİ ALMAMALI —
-- migration'larda sürüm takibi yok, her deploy'da yeniden çalışıyorlar.
UPDATE plans SET active = false, updated_at = NOW()
WHERE kind = 'MANUAL' AND active = true AND updated_at = created_at;
