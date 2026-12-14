package com.ethran.notable.editor

import android.content.Context
import android.net.Uri
import androidx.compose.runtime.snapshotFlow
import androidx.core.net.toUri
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import com.ethran.notable.activity.ActivityHints
import com.ethran.notable.activity.ActivitySubject
import com.ethran.notable.activity.ActivityTarget
import com.ethran.notable.activity.EditorActivity
import com.ethran.notable.data.AppRepository
import com.ethran.notable.data.PageDataManager
import com.ethran.notable.data.PagePreviewStore
import com.ethran.notable.data.PageSaver
import com.ethran.notable.data.copyImageToDatabase
import com.ethran.notable.data.pageAfterDeletion
import com.ethran.notable.data.datastore.EditorSettingCacheManager
import com.ethran.notable.data.datastore.GlobalAppSettings
import com.ethran.notable.data.db.getPageIndex
import com.ethran.notable.data.db.getParentFolder
import com.ethran.notable.data.model.BackgroundType
import com.ethran.notable.di.ApplicationScope
import com.ethran.notable.editor.EditorViewModel.Companion.DEFAULT_PEN_SETTINGS
import com.ethran.notable.editor.canvas.CanvasEventBus
import com.ethran.notable.data.db.Notebook
import com.ethran.notable.data.db.Page
import com.ethran.notable.editor.state.ClipboardStore
import com.ethran.notable.editor.state.FixedView
import com.ethran.notable.ui.viewmodels.RecentNotebooks
import com.ethran.notable.editor.state.History
import com.ethran.notable.editor.state.Mode
import com.ethran.notable.editor.state.SelectionState
import com.ethran.notable.editor.ui.toolbar.model.ToolbarPen
import com.ethran.notable.editor.utils.Eraser
import com.ethran.notable.editor.utils.Pen
import com.ethran.notable.editor.utils.PenSetting
import com.ethran.notable.image.EditorImage
import com.ethran.notable.image.ImageCommand
import com.ethran.notable.image.OpenPage
import com.ethran.notable.io.ExportEngine
import com.ethran.notable.navigation.DeepLink
import com.ethran.notable.io.ExportFormat
import com.ethran.notable.io.ExportTarget
import com.ethran.notable.io.copyLink
import com.ethran.notable.io.pageLinkTitle
import com.ethran.notable.utils.AppResult
import com.ethran.notable.ui.SnackConf
import com.ethran.notable.ui.SnackDispatcher
import com.ethran.notable.ui.components.getFolderList
import dagger.hilt.android.lifecycle.HiltViewModel
import dagger.hilt.android.qualifiers.ApplicationContext
import io.shipbook.shipbooksdk.Log
import io.shipbook.shipbooksdk.ShipBook
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.channels.Channel
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.receiveAsFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.util.Date
import java.util.concurrent.atomic.AtomicBoolean
import javax.inject.Inject
import kotlin.coroutines.cancellation.CancellationException

private val log = ShipBook.getLogger("EditorViewModel")

// --------------------------------------------------------
// 1. UI STATE
// --------------------------------------------------------

/**
 * Flat toolbar/editor UI state exposed to Compose.
 * Also used as `EditorUiState` via typealias for backward compatibility.
 */
data class ToolbarUiState(
    // Document info
    val notebookId: String? = null,
    val pageId: String? = null,
    val isBookActive: Boolean = false,
    val pageNumberInfo: String = "1/1",
    val currentPageNumber: Int = 0,

    // Background
    val backgroundType: String = "native",
    val backgroundPath: String = "blank",
    val backgroundPageNumber: Int = 0,

    // Toolbar visibility & menus
    val isToolbarOpen: Boolean = false,
    val isMenuOpen: Boolean = false,
    val isEraserMenuOpen: Boolean = false,
    /** The pen preset whose stroke menu (size and colour popup) is open, or null. */
    val penMenuPresetId: String? = null,
    val isBackgroundSelectorModalOpen: Boolean = false,
    val showResetView: Boolean = false,

    // Canvas / drawing
    val mode: Mode = Mode.Draw,
    /** Base type of the active pen preset — what strokes persist and renderers key on. */
    val pen: Pen = Pen.BALLPEN,
    /** The active [ToolbarPen] preset; identifies the pen button (two ballpen presets
     * differ only here). */
    val penPresetId: String = ToolbarPen.DEFAULT_PENS.first().id,
    val eraser: Eraser = Eraser.PEN,
    /** Color/size per pen preset, keyed by preset id — a projection of
     * AppSettings.toolbarPens kept in sync by the ViewModel (the preset is the source
     * of truth). */
    val penSettings: Map<String, PenSetting> = DEFAULT_PEN_SETTINGS,
    /** Something is selected. Written only by [EditorViewModel.selectionState]. */
    val isSelectionActive: Boolean = false,
    val hasClipboard: Boolean = false,
    val isQuickNavOpen: Boolean = false,

    /** Menu commands: built-ins and the live code image's (ADR-002). */
    val commands: List<ImageCommand> = emptyList(),

    // Reading (docs/plans/ebook-features.md)
    /** The notebook was made from a PDF or EPUB: the menu offers contents and search. */
    val isBook: Boolean = false,
    val isFinished: Boolean = false,
    /** 1 to 10, or null. */
    val rating: Int? = null,
    /** A contents or search dialog is open over the page. */
    val isBookPanelOpen: Boolean = false,

    /** The share and export choices, opened from the menu. */
    val isShareDialogOpen: Boolean = false,
    /** The notebook's view choices (fit width, fit page, custom), opened from the menu. */
    val isViewDialogOpen: Boolean = false,
    /** The notebook's fixed view; null: each page keeps its own zoom. */
    val fixedView: FixedView? = null,
    /** Pinch and pan, then Set: the custom fixed view is being chosen. */
    val isChoosingCustomView: Boolean = false,
    /** A panel opened by an edge swipe: recent notebooks (left) or the pages (right). */
    val edgePanel: EdgePanel = EdgePanel.None,
    /** Mirror of [CanvasEventBus.isResumed]. */
    val isResumed: Boolean = true,
    /** Mirror of [CanvasEventBus.hasWindowFocus]. */
    val hasWindowFocus: Boolean = true,
    /** A finger is holding/dragging a selection rectangle on the canvas. */
    val isSelectionGestureActive: Boolean = false,
) {
    /** The active preset's setting — what the drawing pipeline draws with. The fallback
     * only triggers if the active preset was deleted mid-session. */
    val activePenSetting: PenSetting
        get() = penSettings[penPresetId] ?: PenSetting(5f, android.graphics.Color.BLACK)

    /** The pen of [presetId] is the one in use. It stays selected in Line mode, which draws with it. */
    fun isPenSelected(presetId: String): Boolean =
        (mode == Mode.Draw || mode == Mode.Line) && penPresetId == presetId

    /**
     * Whether the pen draws (raw drawing on). Derived only, never stored: to change it,
     * change one of its inputs, and the canvas follows the latest state.
     */
    val isDrawing: Boolean
        get() = isResumed && hasWindowFocus &&
                !isSelectionGestureActive && !isSelectionActive &&
                !(isMenuOpen || isEraserMenuOpen || isBackgroundSelectorModalOpen || isBookPanelOpen) &&
                !(isShareDialogOpen || isViewDialogOpen || edgePanel != EdgePanel.None) &&
                penMenuPresetId == null &&
                !isQuickNavOpen
}

/** The panels an edge swipe opens over the page, after reMarkable's drawer and quick browse. */
enum class EdgePanel {
    None,
    /** Swipe in from the upper left edge: the notebooks opened last, and favorite pages. */
    Recents,
    /** Swipe in from the right edge: every page of the notebook, to flip through and open. */
    QuickBrowse,
}


// --------------------------------------------------------
// 2. USER ACTIONS (Intents)
// --------------------------------------------------------

sealed class ToolbarAction {
    object ToggleToolbar : ToolbarAction()
    data class ChangeMode(val mode: Mode) : ToolbarAction()
    /** A pen button was tapped: selects the pen, or toggles its stroke menu if already selected. */
    data class PenButtonTapped(val presetId: String) : ToolbarAction()
    object ClosePenMenu : ToolbarAction()
    data class ChangePenSetting(val presetId: String, val setting: PenSetting) : ToolbarAction()
    data class ChangeEraser(val eraser: Eraser) : ToolbarAction()
    object ToggleMenu : ToolbarAction()
    data class ToggleEraserMenu(val isOpen: Boolean) : ToolbarAction()
    data class ToggleBackgroundSelector(val isOpen: Boolean) : ToolbarAction()
    data class ToggleScribbleToErase(val enabled: Boolean) : ToolbarAction()

    object Undo : ToolbarAction()
    object Redo : ToolbarAction()
    object Paste : ToolbarAction()
    object ResetView : ToolbarAction()
    object ClearAllStrokes : ToolbarAction()

    data class ImagePicked(val uri: Uri) : ToolbarAction()
    data class ExportPage(val format: ExportFormat) : ToolbarAction()
    data class ExportBook(val format: ExportFormat) : ToolbarAction()
    /** Share the page ([book] false) or the notebook as the PDF projection. */
    data class SharePdf(val book: Boolean) : ToolbarAction()
    object CopyPageLink : ToolbarAction()
    object CopyBookLink : ToolbarAction()
    data class BackgroundChanged(val type: String, val path: String?) : ToolbarAction()
    /** A command of the live code image, or its built-in (ADR-002). */
    data class RunCommand(val id: String) : ToolbarAction()

    object NavigateToLibrary : ToolbarAction()
    object NavigateToBugReport : ToolbarAction()
    object NavigateToPages : ToolbarAction()
    object NavigateToHome : ToolbarAction()

    object OpenContents : ToolbarAction()
    object OpenBookSearch : ToolbarAction()
    /** Mark as finished ([finished]) or as unread. */
    data class SetFinished(val finished: Boolean) : ToolbarAction()
    /** 1 to 10, or null for Clear. */
    data class SetRating(val rating: Int?) : ToolbarAction()
    object CloseBookPanel : ToolbarAction()
    /** A contents entry or search result was tapped: show notebook page [pageId]. */
    data class JumpToPage(val pageId: String) : ToolbarAction()
    /** Go to page [number] (1-based) of the notebook, from the contents (docs/plans/library-features.md). */
    data class GoToPageNumber(val number: Int) : ToolbarAction()
    /** Back to where the last jump came from. */
    object JumpBack : ToolbarAction()
    object DismissJumpBack : ToolbarAction()
    object ClearSearchHighlights : ToolbarAction()


    data class ToggleShareDialog(val isOpen: Boolean) : ToolbarAction()
    data class ToggleViewDialog(val isOpen: Boolean) : ToolbarAction()
    /** Null: free zoom per page. [FixedView.Fit.Custom] starts choosing the view (pinch, pan, Set). */
    data class ChooseFixedView(val fit: FixedView.Fit?) : ToolbarAction()
    object SetCustomView : ToolbarAction()
    object CancelCustomView : ToolbarAction()
    data class OpenEdgePanel(val panel: EdgePanel) : ToolbarAction()
    data class UpdateQuickNavOpen(val isOpen: Boolean) : ToolbarAction()
}


// --------------------------------------------------------
// 3. CANVAS COMMANDS (Imperative drawing actions)
// --------------------------------------------------------

sealed class CanvasCommand {
    object Undo : CanvasCommand()
    object Redo : CanvasCommand()
    object Paste : CanvasCommand()
    object ResetView : CanvasCommand()
    object ClearAllStrokes : CanvasCommand()
    object RefreshCanvas : CanvasCommand()
    /** Show the page at [view], or at zoom 1 when null. */
    data class ApplyView(val view: FixedView?) : CanvasCommand()
    /** Take the current zoom and scroll as the notebook's custom view. */
    object CaptureCustomView : CanvasCommand()
    data class CopyImageToCanvas(val uri: Uri) : CanvasCommand()
}

// --------------------------------------------------------
// 4. UI EVENTS (Navigation, Snackbars)
// --------------------------------------------------------

sealed class EditorUiEvent {
    data class NavigateToLibrary(val folderId: String?) : EditorUiEvent()
    data class NavigateToPages(val bookId: String) : EditorUiEvent()
    object NavigateToBugReport : EditorUiEvent()
}

// --------------------------------------------------------
// 5. VIEW MODEL
// --------------------------------------------------------

@HiltViewModel
class EditorViewModel @Inject constructor(
    @param:ApplicationContext private val context: Context,
    val appRepository: AppRepository,
    private val editorSettingCacheManager: EditorSettingCacheManager,
    private val exportEngine: ExportEngine,
    val pageDataManager: PageDataManager,
    val pageLeases: PageLeases,
    private val pageSaver: PageSaver,
    private val pagePreviewStore: PagePreviewStore,
    val snackDispatcher: SnackDispatcher,
    private val historyFactory: History.Factory,
    private val editorImage: EditorImage,
    private val activity: EditorActivity,
) : ViewModel() {
    // ---- Toolbar / UI State (single flat flow) ----
    private val _toolbarState = MutableStateFlow(ToolbarUiState())
    val toolbarState: StateFlow<ToolbarUiState> = _toolbarState.asStateFlow()

    // The page the [PageView] shows, set by [onPageShown], or null while no view is open; drives
    // [prefetchAround].
    private val shownPageId = MutableStateFlow<String?>(null)

    /** The links on book pages, for a finger tap to follow. */
    val linkTaps = LinkTaps()

    init {
        viewModelScope.launch {
            ClipboardStore.content.collect { setHasClipboard(it != null) }
        }
        viewModelScope.launch {
            editorImage.commands.collect { commands -> _toolbarState.update { it.copy(commands = commands) } }
        }
        viewModelScope.launch {
            CanvasEventBus.isResumed.collect { resumed ->
                _toolbarState.update { it.copy(isResumed = resumed) }
            }
        }
        viewModelScope.launch {
            CanvasEventBus.hasWindowFocus.collect { hasFocus ->
                _toolbarState.update { it.copy(hasWindowFocus = hasFocus) }
            }
        }
        // The pen presets in AppSettings are the source of truth for per-pen color/size;
        // mirror them into ToolbarUiState.penSettings so the (non-Compose) drawing
        // pipeline sees changes from any writer — StrokeMenu here, or the settings
        // editor (step 6) while an editor is open. If the active preset was deleted,
        // reselect the first surviving one: without this, drawing would continue with
        // the stale base type and a hardcoded fallback setting, and no button would
        // read selected.
        viewModelScope.launch {
            snapshotFlow { GlobalAppSettings.current.toolbarPens }
                .collect { pens ->
                    _toolbarState.update { state ->
                        val active = pens.find { it.id == state.penPresetId }
                            ?: pens.firstOrNull()
                        state.copy(
                            penSettings = pens.associate { it.id to it.setting() },
                            pen = active?.pen ?: state.pen,
                            penPresetId = active?.id ?: state.penPresetId,
                        )
                    }
                }
        }
        viewModelScope.launch(Dispatchers.IO) {
            shownPageId.collectLatest { pageId -> pageId?.let { prefetchAround(it) } }
        }
        viewModelScope.launch(Dispatchers.IO) {
            shownPageId.collectLatest { pageId -> pageId?.let { prefetchLinks(it) } }
        }
        viewModelScope.launch(Dispatchers.IO) {
            shownPageId.collect { pageId -> pageId?.let { activityShown(it, System.currentTimeMillis()) } }
        }
    }

    private var activityTarget: ActivityTarget? = null

    /** Tells Time's activity which notebook the shown page is of, and whether it shows a PDF or EPUB page. */
    private suspend fun activityShown(pageId: String, at: Long) {
        try {
            val page = pageDataManager.getPageRecord(pageId)
            val document = when (page?.backgroundType?.let(BackgroundType::fromKey)) {
                BackgroundType.AutoPdf, is BackgroundType.Pdf -> true
                else -> false
            }
            val target = page?.notebookId?.let { id ->
                activityTarget?.takeIf { it.subject.id == id }
                    ?: appRepository.bookRepository.getById(id)?.let { nb ->
                        val book = when (BackgroundType.fromKey(nb.defaultBackgroundType)) {
                            BackgroundType.AutoPdf, is BackgroundType.Pdf -> true
                            else -> false
                        }
                        val folders = getFolderList(appRepository, nb.parentFolderId).map { it.title }
                        ActivityTarget(
                            ActivitySubject(nb.id, nb.title, if (book) "document" else "notebook", DeepLink.Book(nb.id).toUri()),
                            ActivityHints(tags = folders.ifEmpty { null }, area = if (book) "reader" else "notebook"),
                        )
                    }
            }
            activityTarget = target
            activity.pageShown(target, document, at)
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            log.w("Activity for page $pageId: ${e.message}")
        }
    }

    /** A stroke was drawn or erased: only its time is noted here. */
    fun onInked() = activity.inked(System.currentTimeMillis())

    /** Contents, search and reading state for a notebook made from a book. */
    val bookReading = BookReading(appRepository, viewModelScope) { showHint(it, 3000) }.also {
        // Pages whose search hits change are drawn fresh on their next visit (docs/plans/library-features.md).
        SearchHighlights.onChanged = { ids -> ids.forEach { id -> pageDataManager.forgetCachedBitmap(id) } }
    }

    private suspend fun prefetchLinks(pageId: String) {
        val shown = com.ethran.notable.editor.OpenPage.load(appRepository, pageId, pageDataManager.getPageRecord(pageId))
        val docPage = BookPages.bookPage(shown.backgroundType, shown.pageNumber) ?: return
        linkTaps.prefetch(shown.backgroundName, docPage)
    }

    /** Shows the notebook page that shows page [docPage] of the document at [source], as a jump. */
    fun goToBookPage(source: String, docPage: Int) {
        viewModelScope.launch(Dispatchers.IO) {
            val id = bookReading.pageShowing(source, docPage)
            if (id == null) showHint("Page ${docPage + 1} of the book is not in this notebook", 3000)
            else withContext(Dispatchers.Main) { onToolbarAction(ToolbarAction.JumpToPage(id)) }
        }
    }

    override fun onCleared() {
        super.onCleared()
        // Highlights belong to this editor's search; the next book starts without them.
        SearchHighlights.onChanged = null
        SearchHighlights.clear()
    }

    // ---- One-Time Events (Channels) ----
    private val uiEventChannel = Channel<EditorUiEvent>(Channel.BUFFERED)
    val uiEvents = uiEventChannel.receiveAsFlow()

    private val canvasCommandChannel = Channel<CanvasCommand>(Channel.BUFFERED)
    val canvasCommands = canvasCommandChannel.receiveAsFlow()

    // ---- Internal document context ----
    private var bookId: String? = null
    private val currentPageId: String get() = _toolbarState.value.pageId.orEmpty()

    // ---- Init guard ----
    private val didInitSettings = AtomicBoolean(false)

    // ---- Selection state (kept for drawing logic compatibility) ----
    /** The only writer of [ToolbarUiState.isSelectionActive]. */
    val selectionState = SelectionState { active ->
        log.v("selection active: $active")
        _toolbarState.update { it.copy(isSelectionActive = active) }
    }

    // --------------------------------------------------------
    // Initialization from persisted settings
    // --------------------------------------------------------

    /**
     * Restores editor settings from the persisted cache.
     * Idempotent: only applies settings on first call; subsequent calls are no-ops.
     */
    fun initFromPersistedSettings() {
        if (!didInitSettings.compareAndSet(false, true)) return
        val settings = editorSettingCacheManager.getEditorSettings()
        val pens = GlobalAppSettings.current.toolbarPens
        // Restore the last-used preset; fall back to the first preset if it was deleted
        // (or the cache predates presets and was discarded by its version gate).
        val preset = pens.find { it.id == settings?.penPresetId } ?: pens.firstOrNull()
        _toolbarState.update {
            it.copy(
                mode = settings?.mode ?: Mode.Draw,
                pen = preset?.pen ?: Pen.BALLPEN,
                penPresetId = preset?.id ?: it.penPresetId,
                eraser = settings?.eraser ?: Eraser.PEN,
                isToolbarOpen = settings?.isToolbarOpen ?: false,
                penSettings = pens.associate { p -> p.id to p.setting() }
                    .ifEmpty { DEFAULT_PEN_SETTINGS }
            )
        }
    }

    /**
     * Called when the EditorView is being disposed.
     * Performs cleanup and exports linked files.
     */
    fun onDispose(page: PageView) {
        // 1. Finish selection operation, and release its EPD refresh handle: nothing else would,
        // and a held handle keeps the next screen on fast refresh.
        selectionState.applySelectionDisplace(page)
        selectionState.reset()
        bookId?.let { bookId ->
            exportEngine.exportToLinkedFileAsync(bookId)
        }

        // 3. Cleanup page resources
        page.disposeOldPage()
        if (editorImage.openPage?.id == currentPageId) editorImage.openPage = null
        activity.closed(System.currentTimeMillis())
        // Stops loading the pages around it. Reset, so a view opened again on the same page
        // prefetches again.
        shownPageId.value = null

        // Save the edits now rather than after the usual delay: the page previews shown next are
        // rendered from the database.
        pageSaver.saveSoon()

    }

    fun createHistory(page: PageView): History = historyFactory.create(page)

    // --------------------------------------------------------
    // Toolbar Action Dispatch
    // --------------------------------------------------------

    fun onToolbarAction(action: ToolbarAction) {
        log.v("onToolbarAction: $action")
        when (action) {
            is ToolbarAction.ToggleToolbar -> {
                // A closed toolbar shows no popups, so none may keep the pen off.
                _toolbarState.update {
                    it.copy(
                        isToolbarOpen = !it.isToolbarOpen,
                        isMenuOpen = false,
                        isEraserMenuOpen = false,
                        penMenuPresetId = null,
                    )
                }
                saveToolbarState()
            }

            is ToolbarAction.ChangeMode -> {
                _toolbarState.update { it.copy(mode = action.mode) }
                saveToolbarState()
            }

            is ToolbarAction.PenButtonTapped -> handlePenButtonTap(action.presetId)
            ToolbarAction.ClosePenMenu -> _toolbarState.update { it.copy(penMenuPresetId = null) }
            is ToolbarAction.ChangePenSetting ->
                handlePenSettingChange(action.presetId, action.setting)
            is ToolbarAction.ChangeEraser -> handleEraserChange(action.eraser)
            is ToolbarAction.ToggleMenu -> {
                _toolbarState.update { it.copy(isMenuOpen = !it.isMenuOpen) }
            }

            is ToolbarAction.ToggleEraserMenu -> {
                _toolbarState.update { it.copy(isEraserMenuOpen = action.isOpen) }
            }

            is ToolbarAction.ToggleBackgroundSelector -> {
                _toolbarState.update { it.copy(isBackgroundSelectorModalOpen = action.isOpen) }
            }

            is ToolbarAction.ToggleScribbleToErase -> updateScribbleToErase(action.enabled)
            is ToolbarAction.ImagePicked -> handleImagePicked(action.uri)
            is ToolbarAction.ExportPage -> handleExport(
                ExportTarget.Page(currentPageId),
                action.format
            )

            is ToolbarAction.ExportBook -> {
                bookId?.let { handleExport(ExportTarget.Book(it), action.format) }
            }

            is ToolbarAction.SharePdf -> {
                val id = bookId
                handleShare(if (action.book && id != null) ExportTarget.Book(id) else ExportTarget.Page(currentPageId))
            }

            ToolbarAction.CopyPageLink -> {
                val pageId = currentPageId
                viewModelScope.launch {
                    val title = pageLinkTitle(appRepository, pageId)
                    copyLink(context, DeepLink.Page(pageId), title, snackDispatcher::showOrUpdateSnack)
                }
            }

            ToolbarAction.CopyBookLink -> bookId?.let { id ->
                viewModelScope.launch {
                    val title = appRepository.bookRepository.getById(id)?.title ?: "Notable notebook"
                    copyLink(context, DeepLink.Book(id), title, snackDispatcher::showOrUpdateSnack)
                }
            }

            is ToolbarAction.BackgroundChanged -> handleBackgroundChange(action.type, action.path)
            is ToolbarAction.RunCommand -> editorImage.runCommand(action.id)

            ToolbarAction.Undo -> sendCanvasCommand(CanvasCommand.Undo)
            ToolbarAction.Redo -> sendCanvasCommand(CanvasCommand.Redo)
            ToolbarAction.Paste -> sendCanvasCommand(CanvasCommand.Paste)
            ToolbarAction.ResetView -> sendCanvasCommand(CanvasCommand.ResetView)
            ToolbarAction.ClearAllStrokes -> sendCanvasCommand(CanvasCommand.ClearAllStrokes)

            ToolbarAction.NavigateToLibrary -> handleNavigateToLibrary()
            ToolbarAction.NavigateToBugReport -> sendUiEvent(EditorUiEvent.NavigateToBugReport)
            ToolbarAction.NavigateToPages -> handleNavigateToPages()
            ToolbarAction.NavigateToHome -> sendUiEvent(EditorUiEvent.NavigateToLibrary(null))

            ToolbarAction.OpenContents -> openBookPanel { bookReading.openContents(currentPageId) }
            ToolbarAction.OpenBookSearch -> openBookPanel { bookReading.openSearch() }
            ToolbarAction.CloseBookPanel -> closeBookPanel()
            is ToolbarAction.JumpToPage -> {
                closeBookPanel()
                if (action.pageId != currentPageId) jumpTo(action.pageId)
            }
            is ToolbarAction.GoToPageNumber -> viewModelScope.launch(Dispatchers.IO) {
                val id = bookReading.pageAt(action.number)
                if (id == null) showHint("No page ${action.number}", 2000)
                else withContext(Dispatchers.Main) { onToolbarAction(ToolbarAction.JumpToPage(id)) }
            }
            ToolbarAction.JumpBack -> bookReading.takeJumpBack()?.let { if (it != currentPageId) changePage(it) }
            ToolbarAction.DismissJumpBack -> bookReading.dismissJumpBack()
            ToolbarAction.ClearSearchHighlights -> {
                SearchHighlights.clear() // drops the cached bitmaps of the pages that had hits
                viewModelScope.launch { CanvasEventBus.forceUpdate.emit(null) } // a full redraw, background included
            }
            is ToolbarAction.SetFinished -> viewModelScope.launch(Dispatchers.IO) {
                bookReading.setFinished(action.finished)?.let { f -> _toolbarState.update { it.copy(isFinished = f) } }
            }
            is ToolbarAction.SetRating -> viewModelScope.launch(Dispatchers.IO) {
                if (bookReading.setRating(action.rating)) _toolbarState.update { it.copy(rating = action.rating) }
            }
            is ToolbarAction.ToggleShareDialog -> {
                _toolbarState.update { it.copy(isShareDialogOpen = action.isOpen) }
            }
            is ToolbarAction.ToggleViewDialog -> {
                _toolbarState.update { it.copy(isViewDialogOpen = action.isOpen) }
            }
            is ToolbarAction.ChooseFixedView -> chooseFixedView(action.fit)
            ToolbarAction.SetCustomView -> sendCanvasCommand(CanvasCommand.CaptureCustomView)
            ToolbarAction.CancelCustomView -> {
                _toolbarState.update { it.copy(isChoosingCustomView = false) }
                sendCanvasCommand(CanvasCommand.ApplyView(_toolbarState.value.fixedView))
            }
            is ToolbarAction.OpenEdgePanel -> openEdgePanel(action.panel)
            is ToolbarAction.UpdateQuickNavOpen -> {
                _toolbarState.update { it.copy(isQuickNavOpen = action.isOpen) }
            }
        }
    }

    // --------------------------------------------------------
    // Toolbar Action Handlers (private)
    // --------------------------------------------------------

    private fun handlePenButtonTap(presetId: String) {
        val preset = GlobalAppSettings.current.toolbarPens.find { it.id == presetId } ?: return
        if (_toolbarState.value.isPenSelected(presetId)) {
            _toolbarState.update {
                it.copy(penMenuPresetId = if (it.penMenuPresetId == presetId) null else presetId)
            }
        } else {
            _toolbarState.update {
                it.copy(
                    pen = preset.pen, penPresetId = presetId, mode = Mode.Draw,
                    penMenuPresetId = null,
                )
            }
            saveToolbarState()
            viewModelScope.launch {
                CanvasEventBus.refreshUi.emit(Unit)
            }
        }
    }

    private fun handleEraserChange(eraser: Eraser) {
        _toolbarState.update { it.copy(eraser = eraser) }
        saveToolbarState()
    }

    /**
     * The preset is the setting: write it back to AppSettings. [ToolbarUiState.penSettings]
     * is updated directly so the drawing pipeline never reads a stale value; the init-block
     * snapshotFlow re-emits the same map (deduped by StateFlow equality) and exists for
     * *other* writers (the settings editor). [GlobalAppSettings] is updated synchronously
     * so rapid StrokeMenu slider changes stay ordered; only the DB write is async.
     */
    private fun handlePenSettingChange(presetId: String, setting: PenSetting) {
        val settings = GlobalAppSettings.current
        val updated = settings.copy(
            toolbarPens = settings.toolbarPens.map {
                if (it.id == presetId) it.copy(color = setting.color, size = setting.strokeSize)
                else it
            }
        )
        GlobalAppSettings.update(updated)
        _toolbarState.update {
            it.copy(penSettings = it.penSettings + (presetId to setting))
        }
        viewModelScope.launch(Dispatchers.IO) {
            appRepository.kvProxy.setAppSettings(updated)
        }
    }

    private fun openBookPanel(open: () -> Unit) {
        _toolbarState.update { it.copy(isMenuOpen = false, isBookPanelOpen = true) }
        open()
    }

    private fun closeBookPanel() {
        bookReading.close()
        _toolbarState.update { it.copy(isBookPanelOpen = false) }
    }

    private fun updateScribbleToErase(enabled: Boolean) {
        viewModelScope.launch(Dispatchers.IO) {
            appRepository.kvProxy.setAppSettings(
                GlobalAppSettings.current.copy(scribbleToEraseEnabled = enabled)
            )
        }
    }

    private fun handleImagePicked(uri: Uri) {
        viewModelScope.launch(Dispatchers.IO) {
            try {
                val copiedFile = copyImageToDatabase(context, uri)
                sendCanvasCommand(CanvasCommand.CopyImageToCanvas(copiedFile.toUri()))
            } catch (e: Exception) {
                snackDispatcher.showOrUpdateSnack(
                    SnackConf(
                        text = "Image import failed: ${e.message}",
                        duration = 3000
                    )
                )
            }
        }
    }

    private fun handleExport(target: ExportTarget, format: ExportFormat) {
        viewModelScope.launch(Dispatchers.IO) {
            try {
                val result = exportEngine.export(target, format)
                snackDispatcher.showOrUpdateSnack(SnackConf(text = result, duration = 4000))
            } catch (e: Exception) {
                snackDispatcher.showOrUpdateSnack(
                    SnackConf(
                        text = "Export failed: ${e.message}",
                        duration = 3000
                    )
                )
            }
        }
    }

    private fun handleShare(target: ExportTarget) {
        viewModelScope.launch(Dispatchers.IO) {
            snackDispatcher.showOrUpdateSnack(SnackConf(text = "Preparing PDF…", duration = 2000))
            val result = exportEngine.sharePdf(target)
            snackDispatcher.showOrUpdateSnack(SnackConf(text = result, duration = 4000))
        }
    }

    private fun handleBackgroundChange(type: String, path: String?) {
        viewModelScope.launch(Dispatchers.IO) {
            val updatedPage = appRepository.edits.setPageBackground(currentPageId, type, path) ?: return@launch

            // Calculate background page number
            val bgPageNum = when (val bgTypeObj = BackgroundType.fromKey(type)) {
                is BackgroundType.Pdf -> bgTypeObj.page
                is BackgroundType.AutoPdf -> {
                    bookId?.let { appRepository.getPageNumber(it, currentPageId) } ?: 0
                }

                else -> 0
            }

            _toolbarState.update {
                it.copy(
                    backgroundType = updatedPage.backgroundType,
                    backgroundPath = updatedPage.background,
                    backgroundPageNumber = bgPageNum
                )
            }
            sendCanvasCommand(CanvasCommand.RefreshCanvas)
        }
    }

    private fun handleNavigateToLibrary() {
        viewModelScope.launch(Dispatchers.IO) {
            val page = appRepository.pageRepository.getById(currentPageId)
            val parentFolder = page?.getParentFolder(appRepository.bookRepository)
            sendUiEvent(EditorUiEvent.NavigateToLibrary(parentFolder))
        }
    }

    private fun handleNavigateToPages() {
        bookId?.let { id ->
            sendUiEvent(EditorUiEvent.NavigateToPages(id))
        }
    }

    // --------------------------------------------------------
    // Drawing State
    // --------------------------------------------------------

    fun setSelectionGestureActive(active: Boolean) {
        _toolbarState.update { it.copy(isSelectionGestureActive = active) }
    }

    // --------------------------------------------------------
    // Book / Page Data
    // --------------------------------------------------------

    /**
     * Loads context data for the toolbar (page number, background info, etc.)
     */
    suspend fun loadToolbarState(bookId: String?, pageId: String) {
        log.v("loadBookData: bookId=$bookId, pageId=$pageId")
        this.bookId = bookId

        val page = appRepository.pageRepository.getById(pageId)

        if (page == null) {
            snackDispatcher.showOrUpdateSnack(
                SnackConf(
                    text = "Could not find page",
                    duration = 3000
                )
            )
            fixNotebook(bookId, pageId)
            return
        }
        val book = bookId?.let { appRepository.bookRepository.getById(it) }

        val pageIndex = book?.getPageIndex(pageId) ?: 0
        val totalPages = book?.pageIds?.size ?: 1

        val backgroundTypeObj = BackgroundType.fromKey(page.backgroundType)
        val bgPageNumber = when (backgroundTypeObj) {
            is BackgroundType.Pdf -> backgroundTypeObj.page
            is BackgroundType.AutoPdf -> {
                bookId?.let { appRepository.getPageNumber(it, pageId) } ?: 0
            }

            else -> 0
        }

        editorImage.openPage = OpenPage(pageId, bookId, pageIndex, totalPages)
        if (book != null) viewModelScope.launch(Dispatchers.IO) {
            val isBook = bookReading.sourceOf(book) != null
            _toolbarState.update { it.copy(isBook = isBook, isFinished = book.finishedAt != null, rating = book.rating) }
            bookReading.opened(book.id)
        }
        _toolbarState.update {
            it.copy(
                notebookId = bookId,
                pageId = pageId,
                isBookActive = bookId != null,
                pageNumberInfo = if (bookId != null) "${pageIndex + 1}/$totalPages" else "1/1",
                currentPageNumber = pageIndex,
                fixedView = bookId?.let { id -> GlobalAppSettings.current.fixedViews[id] },
                backgroundType = page.backgroundType,
                backgroundPath = page.background,
                backgroundPageNumber = bgPageNumber
            )
        }
    }

    // --------------------------------------------------------
    // Fixed view (reMarkable's "Adjust view")
    // --------------------------------------------------------

    private fun chooseFixedView(fit: FixedView.Fit?) {
        _toolbarState.update { it.copy(isViewDialogOpen = false) }
        when (fit) {
            // Pinch and pan to the view, then Set (SetCustomView).
            FixedView.Fit.Custom -> _toolbarState.update { it.copy(isChoosingCustomView = true) }
            null -> saveFixedView(null)
            else -> saveFixedView(FixedView(fit))
        }
    }

    /** Called with the view the page shows when Set is tapped. */
    fun onCustomViewCaptured(zoom: Float, scroll: androidx.compose.ui.geometry.Offset) {
        _toolbarState.update { it.copy(isChoosingCustomView = false) }
        saveFixedView(FixedView(FixedView.Fit.Custom, zoom, scroll.x, scroll.y))
    }

    private fun saveFixedView(view: FixedView?) {
        val id = bookId ?: return
        _toolbarState.update { it.copy(fixedView = view) }
        sendCanvasCommand(CanvasCommand.ApplyView(view))
        viewModelScope.launch(Dispatchers.IO) {
            val settings = GlobalAppSettings.current
            val views = if (view == null) settings.fixedViews - id else settings.fixedViews + (id to view)
            appRepository.kvProxy.setAppSettings(settings.copy(fixedViews = views))
        }
    }

    // --------------------------------------------------------
    // Edge panels: recents (upper left) and quick browse (right)
    // --------------------------------------------------------

    private val _recentNotebooks = MutableStateFlow<List<Notebook>>(emptyList())
    /** The notebooks opened last, for the recents panel. */
    val recentNotebooks: StateFlow<List<Notebook>> = _recentNotebooks.asStateFlow()

    private val _favoritePages = MutableStateFlow<List<Page>>(emptyList())
    /** Favorite pages (QuickNav's), for the recents panel's second tab. */
    val favoritePages: StateFlow<List<Page>> = _favoritePages.asStateFlow()

    private val _bookPageIds = MutableStateFlow<List<String>>(emptyList())
    /** Every page of the open notebook, for quick browse. */
    val bookPageIds: StateFlow<List<String>> = _bookPageIds.asStateFlow()

    private fun openEdgePanel(panel: EdgePanel) {
        // A loose page has nothing to browse.
        if (panel == EdgePanel.QuickBrowse && bookId == null) return
        _toolbarState.update { it.copy(edgePanel = panel, isMenuOpen = false, isEraserMenuOpen = false, penMenuPresetId = null) }
        viewModelScope.launch(Dispatchers.IO) {
            when (panel) {
                EdgePanel.Recents -> {
                    _recentNotebooks.value = RecentNotebooks.of(appRepository.bookRepository.getAll())
                    _favoritePages.value =
                        appRepository.pageRepository.getByIds(GlobalAppSettings.current.quickNavPages)
                }
                EdgePanel.QuickBrowse ->
                    _bookPageIds.value = bookId?.let { appRepository.bookRepository.getById(it)?.pageIds }.orEmpty()
                EdgePanel.None -> {}
            }
        }
    }

    /** Opens [pageId] of this notebook from quick browse. */
    fun openPageFromPanel(pageId: String) {
        onToolbarAction(ToolbarAction.OpenEdgePanel(EdgePanel.None))
        if (pageId != currentPageId) changePage(pageId)
    }

    private fun saveToolbarState() {
        val currentState = _toolbarState.value
        editorSettingCacheManager.setEditorSettings(
            EditorSettingCacheManager.EditorSettings(
                isToolbarOpen = currentState.isToolbarOpen,
                mode = currentState.mode,
                penPresetId = currentState.penPresetId,
                eraser = currentState.eraser,
            )
        )
    }

    /**
     * Attempts to repair potential inconsistencies in the notebook's data structure.
     */
    fun fixNotebook(bookId: String?, pageId: String) {
        log.i("Could not find page, prompting for repair")
        snackDispatcher.showOrUpdateSnack(
            SnackConf(
                text = "Could not find page",
                duration = 60000,
                actions = listOf(
                    "Remove bad page" to {
                        viewModelScope.launch(Dispatchers.IO) {
                            if (bookId != null) {
                                appRepository.edits.deletePage(pageId, bookId)
                            }
                            sendUiEvent(EditorUiEvent.NavigateToLibrary(null))
                        }
                    }
                )
            )
        )
    }

    // --------------------------------------------------------
    // Page navigation
    // --------------------------------------------------------

    /**
     * The open page was deleted, here (page overview, quick nav) or on another device. Shows the
     * page now at its place in the notebook, or leaves for the library when none is left.
     */
    fun onOpenPageDeleted(pageId: String) {
        if (pageId != currentPageId) return
        viewModelScope.launch(Dispatchers.IO) {
            val book = bookId?.let { appRepository.bookRepository.getById(it) }
            val next = pageAfterDeletion(book?.pageIds, _toolbarState.value.currentPageNumber)
            log.i("open page $pageId was deleted; showing ${next ?: "the library"}")
            snackDispatcher.showOrUpdateSnack(SnackConf(text = "This page was deleted", duration = 3000))
            if (next != null) changePage(next)
            else sendUiEvent(EditorUiEvent.NavigateToLibrary(book?.parentFolderId))
        }
    }

    private suspend fun getNextPageId(): String? {
        return if (bookId != null) {
            appRepository.getNextPageIdFromBookAndPageOrCreate(
                pageId = currentPageId, notebookId = bookId!!
            )
        } else null
    }

    private suspend fun getPreviousPageId(): String? {
        return if (bookId != null) {
            appRepository.getPreviousPageIdFromBookAndPage(
                pageId = currentPageId, notebookId = bookId!!
            )
        } else null
    }

    /**
     * Called by the [PageView] once it shows [pageId] and holds its lease. The page it left has lost
     * its lease by then, so [prefetchAround] can cancel that page's load.
     */
    fun onPageShown(pageId: String) {
        shownPageId.value = pageId
    }

    /** Called by the [PageView] once it has left [pageId], to write the page's preview. */
    fun onPageLeft(pageId: String) = pagePreviewStore.request(pageId)

    /**
     * Loads the pages next to the shown [pageId] ahead of a page turn. Loads of pages left behind
     * stop first, so they don't compete with it; the neighbours load once the shown page has, into
     * the budget it leaves.
     */
    private suspend fun prefetchAround(pageId: String) {
        try {
            val neighborIds = neighborsOf(pageId)
            pageDataManager.cancelLoadsExcept(neighborIds.toSet() + pageId)
            // The view reloads the shown page's background; here only its load is waited for.
            pageDataManager.awaitPageLoad(pageId)
            // Admission control evicts to fit before a load; this only catches an under-estimate.
            pageDataManager.trimToBudget()
            pageDataManager.prefetch(neighborIds)
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            log.e("Loading pages around $pageId failed", e)
        }
    }

    /**
     * The next and previous pages in [pageId]'s notebook, next first; empty for a loose page. The
     * notebook is read from the page record, as the page can be shown before [loadToolbarState]
     * sets [bookId].
     */
    private suspend fun neighborsOf(pageId: String): List<String> {
        val pageIds = appRepository.pageRepository.getById(pageId)?.notebookId
            ?.let { appRepository.bookRepository.getById(it)?.pageIds }
            .orEmpty()
        val index = pageIds.indexOf(pageId)
        if (index == -1) return emptyList()
        return listOfNotNull(pageIds.getOrNull(index + 1), pageIds.getOrNull(index - 1))
    }

    fun goToNextPage() {
        log.v("goToNextPage")
        viewModelScope.launch(Dispatchers.IO) {
            getNextPageId()?.let { changePage(it) }
        }
    }

    fun goToPreviousPage() {
        log.v("goToPreviousPage")
        viewModelScope.launch(Dispatchers.IO) {
            getPreviousPageId()?.let { changePage(it) }
        }
    }

    /**
     * Updates the persistence layer and UI state to reflect a change in the currently opened page.
     *
     * This method saves the [newPageId] as the last opened page for the current notebook in the
     * repository. If the page ID has changed, it updates the toolbar state; otherwise, it
     * triggers a UI event to notify the user that the target page is already active.
     *
     * @param newPageId The unique identifier of the page to be set as open.
     */
    private suspend fun updateOpenedPage(newPageId: String) {
        log.v("updateOpenedPage: $newPageId")
        Log.d("EditorView", "Update open page to $newPageId")
        val changed = newPageId != currentPageId
        if (changed) {
            // The View's LaunchedEffect will handle the full load once navigation syncs.
            Log.d("EditorView", "Page changed")
            _toolbarState.update { it.copy(pageId = newPageId) }
            bookReading.pageShown(newPageId) // reading pace, and the way back after a jump
            // Do NOT sync here: syncing the notebook that is open in the editor could download a
            // newer remote copy and rewrite Room underneath the live in-memory state (P19).
            // Sync is deferred to editor close (see onDispose).
        } else {
            Log.d("EditorView", "Tried to change to same page!")
            val snack = SnackConf(text = "Tried to change to same page!", duration = 4000)
            snackDispatcher.showOrUpdateSnack(snack)
            CanvasEventBus.restoreCanvas.emit(Unit)
        }
        // After the switch: the doc commit (on disk) must not delay the page turn.
        bookId?.let { appRepository.edits.setOpenPage(it, newPageId) }
    }

    /**
     * Changes the current page to the one with the specified [id].
     *
     * @param id The unique identifier of the page to switch to.
     */
    /**
     * A jump (contents, search hit, go to page): remembered so the reader can go back
     * (docs/plans/library-features.md, 32); a page with search hits is drawn fresh to show them.
     */
    private fun jumpTo(id: String) {
        val from = currentPageId
        viewModelScope.launch(Dispatchers.IO) {
            bookReading.jumped(from, id)
            withContext(Dispatchers.Main) { changePage(id) }
        }
    }

    fun changePage(id: String) {
        log.d("Changing page to $id, from $currentPageId")
        viewModelScope.launch(Dispatchers.IO) {
            // Update the UI state
            updateOpenedPage(id)

            // Clean the selection state on Main to avoid snapshot violations during composition.
            withContext(Dispatchers.Main.immediate) {
                selectionState.reset()
            }
        }
    }

    // --------------------------------------------------------
    // Toolbar State Sync Helpers
    // --------------------------------------------------------

    fun setHasClipboard(hasClipboard: Boolean) {
        _toolbarState.update { it.copy(hasClipboard = hasClipboard) }
    }

    fun setShowResetView(showResetView: Boolean) {
        _toolbarState.update { it.copy(showResetView = showResetView) }
    }

    // --------------------------------------------------------
    // Event / Command Helpers
    // --------------------------------------------------------

    private fun sendUiEvent(event: EditorUiEvent) {
        log.v("sendUiEvent: $event")
        viewModelScope.launch { uiEventChannel.send(event) }
    }

    private fun sendCanvasCommand(command: CanvasCommand) {
        log.v("sendCanvasCommand: $command")
        viewModelScope.launch { canvasCommandChannel.send(command) }
    }

    companion object {
        // Canonical values live in the default pen presets (ToolbarPen.DEFAULT_PENS) —
        // one source of truth. These are fallbacks only; persisted user presets win.
        val DEFAULT_PEN_SETTINGS = ToolbarPen.defaultPenSettings
    }


    fun showHint(message: String, durationMs: Int = 1500) {
        snackDispatcher.showOrUpdateSnack(
            SnackConf(text = message, duration = durationMs)
        )
    }
}
