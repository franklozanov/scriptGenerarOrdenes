// ============================================================
// MODULE: Main
// Descripción: Punto de entrada UI (onOpen, menús, modales)
// Prioridad de Carga: 12° (depende de todo)
// FASE 5 - Batch 5.2: Main Entry Point
// ============================================================

// --- TRIGGER PRINCIPAL: onOpen() ---

/**
 * Trigger que se ejecuta al abrir el libro de trabajo.
 * Crea los menús de la aplicación y precarga datos en caché.
 */
function onOpen() {
  // 1. Menú de Administrador (Opciones de seguridad y proxy)
  var adminMenu = SpreadsheetApp.getUi().createMenu('🔒 Opciones Admin')
    .addItem('🚀 Inicializar Sistema Completo', 'promptInitializeApp')
    .addItem('Archivar y eliminar orden seleccionada', 'promptArchivarOrdenSeleccionada')
    .addItem('Completar archivos interrumpidos', 'promptCompletarArchivosInterrumpidos')
    .addSeparator()
    .addItem('🔓 Activar bypass de integridad (' + BYPASS_DURACION_MIN + ' min)', 'activarBypassAdmin')
    .addItem('🔒 Desactivar bypass', 'desactivarBypassAdmin')
    .addItem('⏱️ Estado del bypass', 'estadoBypassAdmin');

  // 2. Menú de Configuración General
  var configMenu = SpreadsheetApp.getUi().createMenu('⚙️ Configuración')
    .addItem('📊 Diagnosticar Plantillas', 'diagnosticarPlantillas')
    .addItem('🔄 Forzar Recarga de Plantillas', 'forzarRecargaPlantillas')
    .addItem('🔍 Diagnosticar ConsecutivoImp', 'diagnosticarConsecutivoImp')
    .addItem('🗂️ Reconstruir índice de documentos', 'reconstruirIndiceDocumentos')
    .addSeparator()
    .addSubMenu(adminMenu);

  // 3. Menú Principal (Gestionar OA)
  SpreadsheetApp.getUi().createMenu('Gestionar OA')
    .addItem('📁 Gestionar archivos adjuntos', 'abrirModalSubidaGeneral')
    .addItem('🖨️ Imprimir Orden', 'openPrintDialog')
    .addItem('🚨 Registrar novedad', 'abrirModalRegistroNovedad')
    .addItem('🔄 Refrescar Estado de Documentos', 'forzarActualizacionEstadoDocumentos')
    .addSeparator()
    .addSubMenu(configMenu)
    .addToUi();
  
  // Cache warmup y aviso inicial
  try {
    // La impresión aún persiste su selección por índice; se limpia solo esa clave heredada.
    try {
      var activeEmail = Session.getActiveUser().getEmail();
      if (activeEmail) CacheService.getUserCache().remove('selectedProfileIdx_' + activeEmail);
    } catch (legacyProfileError) {
      Logger.log('No se pudo limpiar selección heredada de impresión: ' + legacyProfileError.message);
    }
    // Precarga solo el índice ligero de identidad; plantillas y Drive siguen bajo demanda.
    warmModalIdentityIndex_();
    syncVerifCantDisponible();
    SpreadsheetApp.getActiveSpreadsheet().toast('✅ Sistema listo.', 'Sistema QMS', 5);
  } catch (e) {
    Logger.log("Error en warmup de caché: " + e.message);
  }
}

/**
 * Archiva y elimina la única fila seleccionada en Ordenes. El acceso se valida
 * con el correo confiable de la sesión, el rol ADMIN registrado y la clave admin.
 */
function promptArchivarOrdenSeleccionada() {
  var ui = SpreadsheetApp.getUi();
  var email = '';
  try { email = Session.getActiveUser().getEmail(); } catch (e) {}
  if (!email) {
    ui.alert('Acceso denegado', 'No se pudo identificar su cuenta de Google.', ui.ButtonSet.OK);
    return;
  }

  var admins = getUserRecordsByEmail_(email);
  var admin = null;
  for (var i = 0; i < admins.length; i++) {
    if (admins[i].rol === 'ADMIN') { admin = admins[i]; break; }
  }
  if (!admin) {
    logChange('VIOLACION_PERMISO', 'Intento de archivar una orden sin rol ADMIN.', email);
    ui.alert('Acceso denegado', 'Esta acción requiere el rol ADMIN.', ui.ButtonSet.OK);
    return;
  }

  var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('Ordenes');
  var selection = sheet ? sheet.getActiveRange() : null;
  if (!sheet || SpreadsheetApp.getActiveSpreadsheet().getActiveSheet().getName() !== 'Ordenes' ||
      !selection || selection.getNumRows() !== 1 || selection.getRow() < 2) {
    ui.alert('Seleccione una orden', 'Seleccione una sola fila de datos en la hoja Ordenes.', ui.ButtonSet.OK);
    return;
  }

  var rowIndex = selection.getRow();
  var headers = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
  var noOrdenCol = getColumnIndexByNameCaseInsensitive(headers, 'NoOrden', false);
  if (!noOrdenCol) {
    ui.alert('Error', 'No se encontró la columna NoOrden en Ordenes.', ui.ButtonSet.OK);
    return;
  }
  var expectedRow = sheet.getRange(rowIndex, 1, 1, headers.length).getValues()[0];
  var noOrden = expectedRow[noOrdenCol - 1];
  if (noOrden === '' || noOrden === null || noOrden === undefined) {
    ui.alert('Error', 'La fila seleccionada no tiene NoOrden.', ui.ButtonSet.OK);
    return;
  }

  withAdminAuth('Archivar y eliminar orden (Admin)', function(authUi) {
    var answer = authUi.alert(
      'Confirmar archivo y eliminación',
      '¿Desea archivar y eliminar la orden ' + noOrden + '? Esta acción no se puede deshacer desde Ordenes.',
      authUi.ButtonSet.YES_NO
    );
    if (answer !== authUi.Button.YES) return;

    var actor = admin.userId;
    var actorLog = admin.userId + ' - ' + (admin.nombreCorto || admin.userId) + ' (' + email + ')';
    try {
      var archiveSheet = asegurarHojaOrdenesArchivadas_(SpreadsheetApp.getActiveSpreadsheet(), 'owner');
      if (!puedeEditarHojaOrdenesArchivadas_(archiveSheet)) {
        authUi.alert('Acceso denegado', 'La función se ejecuta bajo su cuenta actual. El rol ADMIN no concede permisos de Drive; solicite al propietario acceso a la protección histórica.', authUi.ButtonSet.OK);
        return;
      }
      var result = archivarYEliminarOrden_(sheet, rowIndex, expectedRow, actor);
      Logger.log('Archivar orden por ' + actorLog + ': ' + JSON.stringify(result));
      authUi.alert(result && result.status === 'success' ? 'Orden archivada' : 'No se pudo archivar',
        result && result.message ? result.message : 'El proceso no devolvió un resultado válido.', authUi.ButtonSet.OK);
    } catch (e) {
      Logger.log('ERROR archivar orden ' + noOrden + ' por ' + actorLog + ': ' + e.message + '\n' + e.stack);
      authUi.alert('Error', 'No se pudo archivar la orden. Revise el registro de ejecución.', authUi.ButtonSet.OK);
    }
  });
}

/** Reanuda pendientes sin tocar filas que todavía existan en Ordenes. */
function promptCompletarArchivosInterrumpidos() {
  var ui = SpreadsheetApp.getUi();
  var email = '';
  try { email = Session.getActiveUser().getEmail(); } catch (e) {}
  if (!email) {
    ui.alert('Acceso denegado', 'No se pudo identificar su cuenta de Google.', ui.ButtonSet.OK);
    return;
  }
  var records = getUserRecordsByEmail_(email);
  var admin = null;
  for (var i = 0; i < records.length; i++) {
    if (records[i].rol === 'ADMIN') { admin = records[i]; break; }
  }
  if (!admin) {
    logChange('VIOLACION_PERMISO', 'Intento de completar archivos interrumpidos sin rol ADMIN.', email);
    ui.alert('Acceso denegado', 'Esta acción requiere el rol ADMIN.', ui.ButtonSet.OK);
    return;
  }

  withAdminAuth('Completar archivos interrumpidos (Admin)', function(authUi) {
    try {
      var archiveSheet = asegurarHojaOrdenesArchivadas_(SpreadsheetApp.getActiveSpreadsheet(), 'owner');
      if (!puedeEditarHojaOrdenesArchivadas_(archiveSheet)) {
        authUi.alert('Acceso denegado', 'La función se ejecuta bajo su cuenta actual. El rol ADMIN no concede permisos de Drive; solicite al propietario acceso a la protección histórica.', authUi.ButtonSet.OK);
        return;
      }
      var result = recuperarArchivosDeOrdenes_(admin.userId);
      Logger.log('Completar archivos interrumpidos por ' + admin.userId + ' (' + email + '): ' + JSON.stringify(result));
      authUi.alert(result && result.status === 'success' ? 'Proceso completado' : 'No se pudo completar',
        result && result.message ? result.message : 'El proceso no devolvió un resultado válido.', authUi.ButtonSet.OK);
    } catch (e) {
      Logger.log('ERROR completando archivos interrumpidos por ' + admin.userId + ': ' + e.message + '\n' + e.stack);
      authUi.alert('Error', 'No se pudieron completar los archivos interrumpidos: ' + e.message, authUi.ButtonSet.OK);
    }
  });
}

/**
 * Abre el modal de validación (debe ser accionado por el usuario por restricciones de GAS)
 */
function abrirModalValidacion() {
  try {
    var html = HtmlService.createTemplateFromFile('ModalValidacion').evaluate()
      .setWidth(500)
      .setHeight(400);
    SpreadsheetApp.getUi().showModalDialog(html, 'Validación de Acceso al Sistema');
  } catch (e) {
    Logger.log("Error al mostrar ModalValidacion: " + e.message);
    SpreadsheetApp.getUi().alert("Error", "No se pudo cargar el modal de validación: " + e.message, SpreadsheetApp.getUi().ButtonSet.OK);
  }
}

// --- SINCRONIZACIÓN DE DATOS ---

/**
 * Sincroniza valores de VerifCant. Disponible a CantDispAFecha al abrir la hoja.
 * Solo actualiza si VerifCant. Disponible tiene un número >= 0 y es diferente a CantDispAFecha.
 */
function syncVerifCantDisponible() {
  try {
    var ss = SpreadsheetApp.getActiveSpreadsheet();
    var sheet = ss.getSheetByName('Ordenes');
    if (!sheet) {
      Logger.log("syncVerifCantDisponible: Hoja 'Ordenes' no encontrada.");
      return;
    }

    var lastRow = sheet.getLastRow();
    if (lastRow < 2) return; // No hay datos

    var headers = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
    
    // Usar getColumnIndexByNameCaseInsensitive (devuelve base-1)
    var verifCantCol = getColumnIndexByNameCaseInsensitive(headers, 'VerifCant. Disponible', false);
    var cantDispCol = getColumnIndexByNameCaseInsensitive(headers, 'CantDispAFecha', false);

    if (!verifCantCol) {
      Logger.log("syncVerifCantDisponible: Columna 'VerifCant. Disponible' no encontrada.");
      return;
    }
    
    if (!cantDispCol) {
      Logger.log("syncVerifCantDisponible: Columna 'CantDispAFecha' no encontrada.");
      return;
    }

    var dataRange = sheet.getRange(2, 1, lastRow - 1, sheet.getLastColumn());
    var values = dataRange.getValues();
    var updates = [];

    for (var i = 0; i < values.length; i++) {
      var verifCantValue = values[i][verifCantCol - 1]; // -1 para acceso a array base-0
      var cantDispValue = values[i][cantDispCol - 1];

      // Si VerifCant. Disponible es un número >= 0 (no "-")
      if (verifCantValue !== '-' && verifCantValue !== '' && !isNaN(verifCantValue)) {
        var numVerifCant = Number(verifCantValue);
        if (numVerifCant >= 0) {
          // CORRECCIÓN: Solo copiar si 'CantDispAFecha' está vacío, para no sobreescribir datos existentes.
          // Esto asegura que la lógica solo se aplique a filas nuevas o no inicializadas.
          if (cantDispValue === '' || cantDispValue === null || cantDispValue === undefined) {
            updates.push({
              row: i + 2, // +2 porque i empieza en 0 y hay header
              value: numVerifCant
            });
          }
        }
      }
    }

    if (updates.length > 0) {
      Logger.log("syncVerifCantDisponible: Actualizando " + updates.length + " filas.");
      updates.forEach(function(update) {
        sheet.getRange(update.row, cantDispCol).setValue(update.value); // cantDispCol ya es base-1
      });
      SpreadsheetApp.getActiveSpreadsheet().toast(
        'Se sincronizaron ' + updates.length + ' valores de Cantidad Disponible.', 
        'Sincronización', 
        3
      );
    } else {
      Logger.log("syncVerifCantDisponible: No se requieren actualizaciones.");
    }
  } catch (e) {
    Logger.log("ERROR en syncVerifCantDisponible: " + e.message);
    Logger.log("Stack trace: " + e.stack);
  }
}
