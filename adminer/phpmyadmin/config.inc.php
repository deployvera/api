<?php
/**
 * DeployVera paylaşımlı phpMyAdmin yapılandırması (yalnız yönetilen MySQL).
 *
 * Bu kurulum TÜM müşteriler arasında paylaşılıyor; bu yüzden:
 * - Tek sunucu girdisi var ve `auth_type = 'signon'`: giriş formu yok.
 *   Gerçek host/port/kullanıcı/şifre yalnız /pma-launch.php'nin tek
 *   kullanımlık biletten yazdığı sunucu tarafı oturumdan (DVPMASESSID) gelir.
 * - Kullanıcı başka bir sunucu seçemez/yazamaz (AllowArbitraryServer=false).
 * - /phpmyadmin/ altındaki her PHP isteği enforce-prepend.php'de imzalı,
 *   süreli kapı çerezi ister (bkz. pma-gate.php).
 * - Sunucu dosya sistemine dokunan özellikler kapalı: UploadDir/SaveDir boş,
 *   LOAD DATA LOCAL (ldi) içe aktarımı prepend'de reddediliyor.
 *
 * Bu dosyayı değiştirirken src/lib/database-admin-tools.smoke.mjs'deki
 * sabitleme kontrollerini de güncelleyin.
 */

declare(strict_types=1);

$dvBlowfish = @file_get_contents('/run/dbadmin/pma-blowfish.key');
if (!is_string($dvBlowfish) || strlen(trim($dvBlowfish)) !== 32) {
    http_response_code(503);
    exit('phpMyAdmin is not configured.');
}
$cfg['blowfish_secret'] = trim($dvBlowfish);
unset($dvBlowfish);

$i = 1;
$cfg['Servers'][$i]['auth_type'] = 'signon';
$cfg['Servers'][$i]['SignonSession'] = 'DVPMASESSID';
$cfg['Servers'][$i]['SignonCookieParams'] = [
    'lifetime' => 0,
    'path' => '/',
    'domain' => '',
    'secure' => true,
    'httponly' => true,
    'samesite' => 'Lax',
];
$cfg['Servers'][$i]['SignonScript'] = '';
$cfg['Servers'][$i]['SignonURL'] = '/pma-launch.php';
$cfg['Servers'][$i]['LogoutURL'] = '/pma-logout.php';
// Yer tutucu: signon oturumu her istekte gerçek hedefi yazar. Oturum yoksa
// konteynerin kendi loopback'ine düşer; orada MySQL yok.
$cfg['Servers'][$i]['host'] = '127.0.0.1';
$cfg['Servers'][$i]['port'] = '3306';
$cfg['Servers'][$i]['verbose'] = 'DeployVera MySQL';
$cfg['Servers'][$i]['AllowRoot'] = false;
$cfg['Servers'][$i]['AllowNoPassword'] = false;
$cfg['Servers'][$i]['controluser'] = '';
$cfg['Servers'][$i]['controlpass'] = '';
$cfg['Servers'][$i]['pmadb'] = '';
$cfg['Servers'][$i]['only_db'] = '';

$cfg['ServerDefault'] = 1;
$cfg['AllowArbitraryServer'] = false;
$cfg['ArbitraryServerRegexp'] = '';
$cfg['NavigationDisplayServers'] = false;

$cfg['AllowUserDropDatabase'] = false;
$cfg['ShowCreateDb'] = false;
// Şifre DeployVera'da saklanıyor; buradan değiştirilirse bağlantılar kopar.
$cfg['ShowChgPassword'] = false;
$cfg['ShowPhpInfo'] = false;
$cfg['ShowServerInfo'] = false;
$cfg['ShowGitRevision'] = false;
$cfg['VersionCheck'] = false;
$cfg['SendErrorReports'] = 'never';
$cfg['ZeroConf'] = false;
$cfg['PmaNoRelation_DisableWarning'] = true;
$cfg['UserprefsDeveloperTab'] = false;

$cfg['UploadDir'] = '';
$cfg['SaveDir'] = '';
$cfg['TempDir'] = '/var/lib/phpmyadmin/tmp';
// Signon ve phpMyAdmin oturumları Adminer oturumlarından ayrı depoda (bkz. pma-gate.php).
$cfg['SessionSavePath'] = '/var/lib/phpmyadmin/sessions';

$cfg['AllowThirdPartyFraming'] = false;
$cfg['CookieSameSite'] = 'Strict';
$cfg['LoginCookieDeleteAll'] = true;
