# Windows test checklist

Try these in Edge first, then Chrome and Firefox. Use an ordinary 16 GB PC if you can. Where it says Ctrl, that is the Windows key for what is Cmd on a Mac.

If something fails, a screenshot and the browser name is enough. Press F12 and look at the Console tab for red lines; a photo of those helps most.

## 1. First open

- [ ] The site opens with no errors and the status bar at the bottom shows storage used.
- [ ] Windows display scaling at 125% or 150%: text and genome tracks look sharp, not blurry.
- [ ] Scrollbars (Windows always shows them) do not cover table columns or push buttons off the edge.
- [ ] Dark mode in Windows settings: the app follows it and everything stays readable.

## 2. Files in and out

- [ ] Drag a FASTA or FASTQ from File Explorer onto a sample. It is accepted.
- [ ] A file saved in Notepad (Windows line endings) reads the same as one from a Mac or Linux.
- [ ] A folder path with spaces or brackets in it works.
- [ ] Download a results table and a FASTA. Open each: they must not be empty. (This was a real bug, now fixed.)
- [ ] File > "Save the project to a file": Edge and Chrome should ask where to save. Open the project file again on a fresh profile and check the samples come back.

## 3. Keyboard

- [ ] Ctrl+K opens search. Ctrl+Z undoes a rename; Ctrl+Y or Ctrl+Shift+Z redoes it.
- [ ] Ctrl+Z does nothing to the project while you are typing in a box.
- [ ] Alt+\ splits the view, Alt+O switches side, Alt+Shift+T reopens a closed tab. Check none of these opens a browser menu instead, in each browser.
- [ ] Ctrl+C copies in: the annotation table, the alignment (drag across columns first), the tree (select tips), and the sequence editor (select bases). Paste into Notepad to check.
- [ ] Ctrl+A selects all rows in a table.

## 4. Desktop feel

- [ ] Right-click a tab, a table row, and a feature in the genome browser: the app's own menu appears, not the browser's.
- [ ] Double-click an annotation row: the genome opens at that gene.
- [ ] Drag a table column edge to resize it. Drag the splitter between two panes.
- [ ] Close the browser and reopen: your tabs and split layout come back.

## 5. Tools and memory

- [ ] Run the pipeline on a small sample (Read QC, assembly, annotation). It finishes.
- [ ] Watch Task Manager during a long-read assembly. Note the browser's peak memory and whether the PC stays usable.
- [ ] Open Compare genomes with two or more genomes. The ribbons and dot plot draw.
- [ ] Open a protein (paste a sequence, or drop a PDB file). The tracks and 3D view draw.
- [ ] Cloning: try a Gibson assembly of two parts and look at the primers and gel.

## 6. Figures

- [ ] Save figure from the genome browser: SVG, PNG and PDF all download and open (PDF in Edge, SVG in a browser, PNG in Photos).
- [ ] The SVG opens in PowerPoint or Inkscape with editable text.

## 7. Infex site

- [ ] infex.bioscry.app asks for an email and sends a code to an @infextx.com address.
- [ ] Everything above works there too; the licences page shows the not-for-commercial-use note.
