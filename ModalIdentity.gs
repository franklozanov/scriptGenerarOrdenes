/** Lightweight, email-scoped identity data for operational modals. */
var MODAL_IDENTITY_CACHE_TTL_SECONDS = 180;

function getModalIdentity() {
  var startedAt = Date.now();
  var result = { status: 'error', profiles: [], selectedUserId: '', webAppUrl: '', message: '' };
  try {
    var email = '';
    try { email = (Session.getActiveUser().getEmail() || '').toString().trim().toLowerCase(); } catch (sessionError) {}
    if (!email) {
      result.message = 'No se pudo identificar la cuenta de Google de esta sesión.';
      return result;
    }
    var ss = SpreadsheetApp.getActiveSpreadsheet();
    if (!ss) {
      result.message = 'No se pudo acceder al libro actual.';
      return result;
    }
    var identity = modalProfilesForEmail_(ss, email, false);
    var profiles = identity.profiles;
    result.metrics = { cache: identity.cacheStatus };
    result.profiles = profiles;
    result.status = profiles.length ? 'success' : 'error';
    result.message = profiles.length ? '' : 'Esta cuenta no tiene perfiles asociados en Usuarios.';
    result.selectedUserId = getModalSelectedUserId_(ss, email, profiles);
    try { result.webAppUrl = getWebAppUrl() || ''; } catch (urlError) {}
    return result;
  } catch (e) {
    Logger.log('getModalIdentity error: ' + e.message);
    result.message = 'No fue posible cargar la identidad. Intente de nuevo.';
    return result;
  } finally {
    Logger.log('modal_identity_ms=' + (Date.now() - startedAt));
  }
}

function saveModalUserProfile(userId) {
  var startedAt = Date.now();
  try {
    userId = userId === null || userId === undefined ? '' : userId.toString().trim();
    if (!userId) return { status: 'error', message: 'Seleccione un perfil válido.' };
    var email = '';
    try { email = (Session.getActiveUser().getEmail() || '').toString().trim().toLowerCase(); } catch (sessionError) {}
    if (!email) return { status: 'error', message: 'No se pudo identificar la cuenta de Google de esta sesión.' };
    var ss = SpreadsheetApp.getActiveSpreadsheet();
    if (!ss) return { status: 'error', message: 'No se pudo acceder al libro actual.' };
    // Re-read Usuarios for authorization; never trust a cached association on mutation.
    var profiles = modalProfilesForEmail_(ss, email, true).profiles;
    var valid = profiles.some(function(profile) { return profile.userId === userId; });
    if (!valid) return { status: 'error', message: 'El perfil seleccionado no está asociado a esta cuenta.' };
    var key = modalSelectionCacheKey_(ss.getId(), email);
    try {
      CacheService.getUserCache().put(key, userId, 21600);
      return { status: 'success', message: 'Perfil guardado.', data: { selectedUserId: userId, persisted: true } };
    } catch (cacheError) {
      Logger.log('Modal profile preference was not persisted: ' + cacheError.message);
      return { status: 'success', message: 'Perfil seleccionado para esta sesión; no se pudo guardar la preferencia.', data: { selectedUserId: userId, persisted: false } };
    }
  } catch (e) {
    Logger.log('saveModalUserProfile error: ' + e.message);
    return { status: 'error', message: 'No fue posible guardar el perfil.' };
  } finally {
    Logger.log('modal_profile_save_ms=' + (Date.now() - startedAt));
  }
}

function modalProfilesForEmail_(ss, email, forceFresh) {
  var cache = null;
  var cacheKey = modalDirectoryCacheKey_(ss.getId());
  var generationKey = modalDirectoryGenerationKey_(ss.getId());
  var recordsByEmail = null;
  var generation = '';
  var cacheStatus = 'miss';
  try {
    cache = CacheService.getScriptCache();
    var pair = cache.getAll([cacheKey, generationKey]);
    generation = pair[generationKey] || '';
    if (!generation) {
      generation = Utilities.getUuid();
      cache.put(generationKey, generation, MODAL_IDENTITY_CACHE_TTL_SECONDS);
      pair = cache.getAll([cacheKey, generationKey]);
      generation = pair[generationKey] || generation;
    }
    if (!forceFresh && pair[cacheKey]) {
      var entry = JSON.parse(pair[cacheKey]);
      if (entry.generation === generation && entry.recordsByEmail) {
        recordsByEmail = entry.recordsByEmail;
        cacheStatus = 'hit';
      }
    }
  } catch (cacheReadError) { Logger.log('Modal identity cache read failed: ' + cacheReadError.message); }
  if (!recordsByEmail) {
    var sheet = ss.getSheetByName('Usuarios');
    if (!sheet) throw new Error('Usuarios sheet missing');
    var values = sheet.getDataRange().getValues();
    recordsByEmail = Object.create(null);
    var seenUserIdsByEmail = Object.create(null);
    if (values.length > 1) {
      var headers = values[0];
      var userCol = getColumnIndexByNameCaseInsensitive(headers, 'UserID', false);
      var fullCol = getColumnIndexByNameCaseInsensitive(headers, 'Nombre Completo', false);
      var shortCol = getColumnIndexByNameCaseInsensitive(headers, 'NombreCorto', false);
      var emailCol = getColumnIndexByNameCaseInsensitive(headers, 'Email', false);
      var roleCol = getColumnIndexByNameCaseInsensitive(headers, 'Rol', false);
      if (!userCol || !emailCol) throw new Error('Usuarios headers missing');
      for (var i = 1; i < values.length; i++) {
        var row = values[i];
        var rowUserId = row[userCol - 1] ? row[userCol - 1].toString().trim() : '';
        var rowEmail = row[emailCol - 1] ? row[emailCol - 1].toString().trim().toLowerCase() : '';
        if (!rowUserId || !rowEmail) continue;
        var role = roleCol && row[roleCol - 1] ? row[roleCol - 1].toString().trim().toUpperCase() : '';
        if (role && ['ADMIN', 'QA', 'STANDARD'].indexOf(role) === -1) continue;
        if (!Object.prototype.hasOwnProperty.call(recordsByEmail, rowEmail)) {
          recordsByEmail[rowEmail] = [];
          seenUserIdsByEmail[rowEmail] = Object.create(null);
        }
        if (Object.prototype.hasOwnProperty.call(seenUserIdsByEmail[rowEmail], rowUserId)) continue;
        seenUserIdsByEmail[rowEmail][rowUserId] = true;
        recordsByEmail[rowEmail].push({
          userId: rowUserId,
          nombreCompleto: fullCol && row[fullCol - 1] ? row[fullCol - 1].toString().trim() : '',
          nombreCorto: shortCol && row[shortCol - 1] ? row[shortCol - 1].toString().trim() : '',
          rol: role
        });
      }
    }
    try {
      if (!cache) cache = CacheService.getScriptCache();
      // Re-read both keys immediately before write. If an edit invalidated meanwhile,
      // a late writer's old generation will never be accepted by subsequent readers.
      var latest = cache.getAll([cacheKey, generationKey]);
      var latestGeneration = latest[generationKey] || '';
      if (latestGeneration && latestGeneration === generation) {
        cache.put(cacheKey, JSON.stringify({ generation: generation, recordsByEmail: recordsByEmail }), MODAL_IDENTITY_CACHE_TTL_SECONDS);
      }
    } catch (cacheWriteError) { Logger.log('Modal identity cache write failed: ' + cacheWriteError.message); }
  }
  var emailProfiles = recordsByEmail[email];
  return { profiles: Array.isArray(emailProfiles) ? emailProfiles : [], cacheStatus: cacheStatus };
}

function getModalSelectedUserId_(ss, email, profiles) {
  if (!profiles || profiles.length === 0) return '';
  if (profiles.length === 1) return profiles[0].userId;
  try {
    var selected = CacheService.getUserCache().get(modalSelectionCacheKey_(ss.getId(), email));
    if (selected && profiles.some(function(p) { return p.userId === selected; })) return selected;
  } catch (e) { Logger.log('Modal selection cache read failed: ' + e.message); }
  return '';
}

/** Best-effort onOpen warmup: only builds the book-scoped directory if absent. */
function warmModalIdentityIndex_() {
  var startedAt = Date.now();
  try {
    var ss = SpreadsheetApp.getActiveSpreadsheet();
    if (!ss) return;
    var cacheKey = modalDirectoryCacheKey_(ss.getId());
    var generationKey = modalDirectoryGenerationKey_(ss.getId());
    var cache = CacheService.getScriptCache();
    var pair = cache.getAll([cacheKey, generationKey]);
    if (pair[generationKey] && pair[cacheKey]) {
      var entry = JSON.parse(pair[cacheKey]);
      if (entry.generation === pair[generationKey]) return;
    }
    modalProfilesForEmail_(ss, '', true);
  } catch (e) {
    Logger.log('Modal identity warmup skipped: ' + e.message);
  } finally {
    Logger.log('modal_identity_warmup_ms=' + (Date.now() - startedAt));
  }
}

function modalSelectionCacheKey_(spreadsheetId, email) {
  var digest = Utilities.base64EncodeWebSafe(Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, email)).replace(/=+$/g, '');
  return 'modalSelected_v1_' + spreadsheetId + '_' + digest;
}

function modalDirectoryCacheKey_(spreadsheetId) { return 'modalUsers_v2_' + spreadsheetId; }
function modalDirectoryGenerationKey_(spreadsheetId) { return 'modalUsersGen_v2_' + spreadsheetId; }

function invalidateModalIdentityCache_(spreadsheetId) {
  try { CacheService.getScriptCache().put(modalDirectoryGenerationKey_(spreadsheetId), Utilities.getUuid(), MODAL_IDENTITY_CACHE_TTL_SECONDS); }
  catch (e) { Logger.log('Modal identity cache invalidation failed: ' + e.message); }
}
