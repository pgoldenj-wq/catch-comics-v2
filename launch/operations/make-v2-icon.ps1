# Draws the Command Centre V2 icon (red tile, two white board columns, black
# "V2" speech bubble) at 16-256px and writes a multi-size .ico. Run once.
Add-Type -AssemblyName System.Drawing
$out = Join-Path $PSScriptRoot 'command-centre-v2.ico'
$sizes = 16,24,32,48,64,128,256
$pngs = @()
function RR($g,$b,$x,$y,$w,$h,$r){ $p=New-Object System.Drawing.Drawing2D.GraphicsPath; $d=2*$r
  $p.AddArc($x,$y,$d,$d,180,90);$p.AddArc($x+$w-$d,$y,$d,$d,270,90);$p.AddArc($x+$w-$d,$y+$h-$d,$d,$d,0,90);$p.AddArc($x,$y+$h-$d,$d,$d,90,90);$p.CloseFigure();$g.FillPath($b,$p) }
foreach($s in $sizes){
  $bmp=New-Object System.Drawing.Bitmap $s,$s; $g=[System.Drawing.Graphics]::FromImage($bmp)
  $g.SmoothingMode='AntiAlias'; $g.TextRenderingHint='AntiAliasGridFit'; $k=$s/64.0
  $red=New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(232,39,42))
  $wh=[System.Drawing.Brushes]::White; $bk=New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(10,10,10))
  RR $g $red 0 0 $s $s (12*$k)
  RR $g $wh (8*$k) (10*$k) (20*$k) (44*$k) (4*$k)
  RR $g $wh (34*$k) (10*$k) (22*$k) (28*$k) (4*$k)
  RR $g $red (12*$k) (16*$k) (12*$k) (5*$k) (1.5*$k)
  RR $g $bk (12*$k) (25*$k) (12*$k) (5*$k) (1.5*$k)
  RR $g $bk (38*$k) (16*$k) (14*$k) (5*$k) (1.5*$k)
  RR $g $bk (33*$k) (42*$k) (25*$k) (16*$k) (3*$k)
  if($s -ge 24){ $f=New-Object System.Drawing.Font 'Segoe UI',([float](9.5*$k)),([System.Drawing.FontStyle]::Bold),([System.Drawing.GraphicsUnit]::Pixel)
    $sf=New-Object System.Drawing.StringFormat; $sf.Alignment='Center'; $sf.LineAlignment='Center'
    $rect=New-Object System.Drawing.RectangleF ([float](33*$k)),([float](42*$k)),([float](25*$k)),([float](16*$k))
    $g.DrawString('V2',$f,$wh,$rect,$sf) }
  $ms=New-Object System.IO.MemoryStream; $bmp.Save($ms,[System.Drawing.Imaging.ImageFormat]::Png); $pngs+=,($ms.ToArray()); $g.Dispose(); $bmp.Dispose()
}
$fs=[System.IO.File]::Create($out); $w=New-Object System.IO.BinaryWriter $fs
$w.Write([UInt16]0);$w.Write([UInt16]1);$w.Write([UInt16]$sizes.Count)
$off=6+16*$sizes.Count
for($i=0;$i -lt $sizes.Count;$i++){ $s=$sizes[$i]; $b=if($s -ge 256){0}else{$s}
  $w.Write([byte]$b);$w.Write([byte]$b);$w.Write([byte]0);$w.Write([byte]0);$w.Write([UInt16]1);$w.Write([UInt16]32);$w.Write([UInt32]$pngs[$i].Length);$w.Write([UInt32]$off);$off+=$pngs[$i].Length }
foreach($p in $pngs){$w.Write($p)}; $w.Close()
Write-Host "Wrote $out"
