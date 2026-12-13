using System.Text.Json.Nodes;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;
using System.Windows.Controls.Primitives;
using System.Windows.Documents;
using System.Windows.Media;
using System.Windows.Shapes;
namespace Veilbird;

/// <summary>
/// The "Activity" panel beside the connect page: open connections, where this connection's traffic went
/// (by domain and by app), proxied vs direct per hour, and the names looked up. The core keeps all of it in
/// memory while connected and forgets it on disconnect; nothing is stored or sent.
/// </summary>
public sealed class ActivityPanel:Border {
    private static readonly Brush Direct=Look.Hex("#9999A4"),Row=Look.Hex("#29292D"),Line=Look.Hex("#303034"),Card=Look.Hex("#202023"),Dim=Look.Hex("#9999A4");
    private string tab="conns",filter="all",query="";
    private JsonNode? data;
    private string node="";
    private Dictionary<string,Queue<long>> samples=new();
    private readonly StackPanel tabs=new() {Orientation=Orientation.Horizontal};
    private readonly Grid toolbar=new() {Margin=new Thickness(0,14,0,0)};
    private readonly StackPanel chips=new() {Orientation=Orientation.Horizontal};
    private readonly ContentControl body=new() {Focusable=false};
    private readonly TextBox search=new() {Width=220,Height=28,FontSize=12,Padding=new Thickness(26,0,8,0),VerticalContentAlignment=VerticalAlignment.Center};

    /// The row menu's actions, set by the window: a quick rule (name, whole site, policy; true when it applied at
    /// once), the rules changed back (undo), close one connection, open the rules page.
    public Func<string,bool,string,Task<bool>>? AddRule;
    public Func<Task>? RulesRestored;
    public Action<string>? CloseConnection;
    public Action? OpenRules;
    /// The connection whose route the "why" panel explains (its id, and the row as last seen).
    private string whyId="";
    private JsonNode? whyRow;
    /// A rule from the panel covers the whole site (true) or only this name.
    private bool wholeSite=true;
    /// The list as it was when the pointer came onto it: rows keep their places, so a click or right click lands
    /// on the row that was under the pointer. Their figures still update.
    private List<JsonNode>? held;
    /// The list is not rebuilt while a row's menu is open (the menu would close with its row).
    private bool menuOpen;
    private readonly Border toast=new() {Background=Look.Hex("#303035"),CornerRadius=new CornerRadius(8),Padding=new Thickness(16,10,16,10),
        HorizontalAlignment=HorizontalAlignment.Center,VerticalAlignment=VerticalAlignment.Bottom,Margin=new Thickness(0,0,0,4),Visibility=Visibility.Collapsed};
    private readonly System.Windows.Threading.DispatcherTimer toastTimer=new() {Interval=TimeSpan.FromSeconds(6)};

    public ActivityPanel() {
        toastTimer.Tick+=(_,_)=>{toastTimer.Stop();toast.Visibility=Visibility.Collapsed;};
        BorderBrush=Look.Hex("#29292D");BorderThickness=new Thickness(1,0,0,0);
        var title=new TextBlock {Text=L10n.Text("activity_title"),FontSize=17,FontWeight=FontWeights.SemiBold,VerticalAlignment=VerticalAlignment.Center,Margin=new Thickness(0,0,16,0)};
        var tabsBox=new Border {Background=Look.Hex("#1E1E22"),CornerRadius=new CornerRadius(3),Padding=new Thickness(2),Child=tabs,VerticalAlignment=VerticalAlignment.Center};
        var note=new StackPanel {Orientation=Orientation.Horizontal,VerticalAlignment=VerticalAlignment.Center};
        note.Children.Add(new Rectangle {Width=6,Height=6,Fill=Look.Hex("#9999A4"),Margin=new Thickness(0,0,6,0),VerticalAlignment=VerticalAlignment.Center});
        note.Children.Add(new TextBlock {Text=L10n.Text("activity_local_only"),FontSize=12,Foreground=Look.Faint,TextWrapping=TextWrapping.NoWrap,TextTrimming=TextTrimming.CharacterEllipsis});
        var head=new Grid();
        head.ColumnDefinitions.Add(new ColumnDefinition {Width=GridLength.Auto});head.ColumnDefinitions.Add(new ColumnDefinition {Width=GridLength.Auto});head.ColumnDefinitions.Add(new ColumnDefinition {Width=new GridLength(1,GridUnitType.Star)});
        head.Children.Add(title);Grid.SetColumn(tabsBox,1);head.Children.Add(tabsBox);
        note.HorizontalAlignment=HorizontalAlignment.Right;note.Margin=new Thickness(12,0,0,0);Grid.SetColumn(note,2);head.Children.Add(note);

        // Filter chips and the search box (connections only).
        var hint=new TextBlock {Text=L10n.Text("activity_filter"),FontSize=12,Foreground=Look.Faint,Margin=new Thickness(27,0,8,0),VerticalAlignment=VerticalAlignment.Center,IsHitTestVisible=false,TextWrapping=TextWrapping.NoWrap,TextTrimming=TextTrimming.CharacterEllipsis};
        var glass=Look.Icon("",11,Look.Faint);glass.HorizontalAlignment=HorizontalAlignment.Left;glass.Margin=new Thickness(9,0,0,0);glass.IsHitTestVisible=false;
        AutomationProperties.SetName(search,L10n.Text("activity_filter"));
        search.TextChanged+=(_,_)=>{hint.Visibility=search.Text.Length==0?Visibility.Visible:Visibility.Collapsed;query=search.Text.Trim();Fill();};
        var box=new Grid {HorizontalAlignment=HorizontalAlignment.Right};box.Children.Add(search);box.Children.Add(hint);box.Children.Add(glass);
        toolbar.Children.Add(chips);toolbar.Children.Add(box);

        var root=new DockPanel {Margin=new Thickness(24,16,24,16)};
        DockPanel.SetDock(head,Dock.Top);root.Children.Add(head);
        DockPanel.SetDock(toolbar,Dock.Top);root.Children.Add(toolbar);
        root.Children.Add(body);
        var layers=new Grid();layers.Children.Add(root);layers.Children.Add(toast);
        Child=layers;
        Fill();
    }

    /// New figures from the core (null when not connected), and the location carrying proxied traffic.
    public void Update(JsonNode? next,string location) {
        // Only sample new snapshots. Filtering and re-rendering don't advance the series.
        var recent=new Dictionary<string,Queue<long>>();
        if(next?["conns"] is JsonArray rows) {
            foreach(var row in rows) {
                if(row is null || Str(row["id"]) is not {Length:>0} id) continue;
                if(!samples.TryGetValue(id,out var history)) history=new Queue<long>(15);
                if(history.Count==15) history.Dequeue();
                history.Enqueue(Math.Max(0,Num(row["rate"])));
                recent[id]=history;
            }
        }
        samples=recent;
        data=next;node=location;
        if(next is null) {whyId="";whyRow=null;}
        if(!menuOpen) Fill();
    }

    private void Fill() {
        var conns=data?["conns"] as JsonArray;
        var count=conns?.Count??0;
        tabs.Children.Clear();
        foreach(var (key,label) in new[]{("conns","activity_connections"),("rank","activity_ranking"),("hours","activity_traffic"),("dns","activity_dns")}) {
            var on=tab==key;
            var content=new StackPanel {Orientation=Orientation.Horizontal};
            content.Children.Add(new TextBlock {Text=L10n.Text(label),FontSize=13,Foreground=on?Look.Text:Look.Secondary,VerticalAlignment=VerticalAlignment.Center});
            if(key=="conns"&&data is not null) content.Children.Add(new TextBlock {Text=count.ToString(L10n.Culture),FontFamily=Mono,FontSize=11,Foreground=Look.Secondary,Margin=new Thickness(6,0,0,0),VerticalAlignment=VerticalAlignment.Center});
            var button=new Button {Content=content,Height=28,Padding=new Thickness(14,0,14,0),Background=on?Look.Hex("#343439"):Brushes.Transparent,HorizontalContentAlignment=HorizontalAlignment.Center};
            AutomationProperties.SetName(button,L10n.Text(label)+(on?L10n.Text("current_page"):""));
            button.Click+=(_,_)=>{tab=key;Fill();};
            tabs.Children.Add(button);
        }
        toolbar.Visibility=tab=="conns"&&data is not null?Visibility.Visible:Visibility.Collapsed;
        if(data is null) {body.Content=Empty(L10n.Text("activity_empty"));return;}
        body.Content=tab switch {"rank"=>Ranking(),"hours"=>Hours(),"dns"=>Lookups(),_=>Connections(conns??new JsonArray())};
    }

    // The lists are rebuilt every second: the new one keeps the scroll position of the one it replaces.
    private ScrollViewer? scroll;
    private string scrollTab="";
    private ScrollViewer Scroll(UIElement content) {
        var viewer=new ScrollViewer {Content=content,VerticalScrollBarVisibility=ScrollBarVisibility.Auto,Focusable=false};
        if(scroll is not null&&scrollTab==tab) viewer.ScrollToVerticalOffset(scroll.VerticalOffset);
        scroll=viewer;scrollTab=tab;
        return viewer;
    }
    private static readonly FontFamily Mono=new("Cascadia Mono, Consolas");
    private static TextBlock Text(string text,double size=13,Brush? color=null,bool mono=false,TextAlignment align=TextAlignment.Left)=>new() {
        Text=text,FontSize=mono?size-1:size,FontFamily=mono?Mono:null,Foreground=color??Look.Text,TextAlignment=align,TextWrapping=TextWrapping.NoWrap,TextTrimming=TextTrimming.CharacterEllipsis,VerticalAlignment=VerticalAlignment.Center};
    private static FrameworkElement Empty(string text)=>new TextBlock {Text=text,FontSize=13,Foreground=Look.Secondary,TextWrapping=TextWrapping.Wrap,TextAlignment=TextAlignment.Center,HorizontalAlignment=HorizontalAlignment.Center,VerticalAlignment=VerticalAlignment.Center,MaxWidth=320};
    private static Rectangle Dot(bool proxy)=>new() {Width=6,Height=6,Fill=proxy?Look.Accent:Direct,VerticalAlignment=VerticalAlignment.Center};
    private static long Num(JsonNode? value)=>long.TryParse(value?.ToString(),out var number)?number:0;
    private static bool Flag(JsonNode? value)=>value?.GetValue<bool>()==true;
    private static string Str(JsonNode? value)=>value?.GetValue<string>()??"";
    public static string Size(long value) {double bytes=value;string[] units={"B","KB","MB","GB","TB"};var i=0;while(bytes>=1024&&i<units.Length-1){bytes/=1024;i++;}return bytes.ToString(i==0?"0":i<3?"0":"0.##",L10n.Culture)+" "+units[i];}
    private static string Rate(long value)=>value<=0?"0 B/s":Size(value)+"/s";
    private string Exit(JsonNode row)=>Flag(row["proxy"])?(node.Length>0?node:Str(row["via"])):L10n.Text("activity_direct");

    private static Grid Table(params GridLength[] columns) {
        var grid=new Grid();
        foreach(var width in columns) grid.ColumnDefinitions.Add(new ColumnDefinition {Width=width});
        return grid;
    }
    private static GridLength Px(double value)=>new(value);
    private static GridLength Star(double value)=>new(value,GridUnitType.Star);
    private static Border Line_(UIElement content,double height,Brush line)=>new() {Height=height,BorderBrush=line,BorderThickness=new Thickness(0,0,0,1),Child=content};
    private static void Put(Grid grid,UIElement element,int column,double gap=12) {
        if(element is FrameworkElement framework&&column>0) framework.Margin=new Thickness(gap,framework.Margin.Top,framework.Margin.Right,framework.Margin.Bottom);
        Grid.SetColumn(element,column);grid.Children.Add(element);
    }

    private FrameworkElement Connections(JsonArray conns) {
        // The filter chips show the counts of all open connections.
        var proxied=conns.Count(c=>Flag(c?["proxy"]));
        chips.Children.Clear();
        foreach(var (key,label,number,brush) in new[]{("all","activity_all",conns.Count,(Brush?)null),("proxy","activity_proxy",proxied,Look.Accent),("direct","activity_direct",conns.Count-proxied,Direct)}) {
            var on=filter==key;
            var content=new StackPanel {Orientation=Orientation.Horizontal};
            if(brush is not null) content.Children.Add(new Rectangle {Width=6,Height=6,Fill=brush,Margin=new Thickness(0,0,6,0),VerticalAlignment=VerticalAlignment.Center});
            content.Children.Add(new TextBlock {Text=L10n.Text(label),FontSize=12,Foreground=on?Look.Text:Look.Secondary,VerticalAlignment=VerticalAlignment.Center});
            content.Children.Add(new TextBlock {Text=number.ToString(L10n.Culture),FontFamily=Mono,FontSize=11,Foreground=on?Look.Text:Look.Secondary,Margin=new Thickness(6,0,0,0),VerticalAlignment=VerticalAlignment.Center});
            var chip=new Button {Content=content,Height=26,Padding=new Thickness(10,0,10,0),Margin=new Thickness(0,0,6,0),Background=on?Look.Selected:Look.Surface};
            chip.Click+=(_,_)=>{filter=key;Fill();};
            chips.Children.Add(chip);
        }
        var shown=conns.Where(c=>c is not null).Select(c=>c!).Where(c=>filter=="all"||Flag(c["proxy"])==(filter=="proxy"))
            .Where(c=>query.Length==0||new[]{Str(c["host"]),Str(c["rule"]),Str(c["process"]),Exit(c)}.Any(v=>v.Contains(query,StringComparison.OrdinalIgnoreCase))).Take(100).ToList();
        if(!body.IsMouseOver) held=null;
        else if(held is null) held=shown;
        else {
            var now=new Dictionary<string,JsonNode>();
            foreach(var c in conns) if(c is not null&&Str(c["id"]) is {Length:>0} id) now[id]=c;
            shown=held.Select(h=>now.TryGetValue(Str(h["id"]),out var n)?n:h).ToList();
        }
        // The details take a column at the right; the list narrows (app and rule go to the details).
        if(whyId.Length>0) whyRow=conns.FirstOrDefault(c=>c is not null&&Str(c["id"])==whyId)??whyRow;
        var narrow=whyId.Length>0&&whyRow is not null;
        GridLength[] columns=narrow?new[]{Px(14),Star(1),Px(0),Px(0),Px(76),Px(76)}:new[]{Px(14),Star(1.5),Px(90),Star(1),Px(76),Px(116)};
        var header=Table(columns);
        var labels=new[]{"","activity_domain","activity_app","activity_rule","activity_out","activity_down"};
        for(var i=1;i<labels.Length;i++) if(!narrow||i is not (2 or 3)) Put(header,Text(L10n.Text(labels[i]),11,Look.Faint,align:i==5?TextAlignment.Right:TextAlignment.Left),i,i==1?0:12);
        var list=new StackPanel();
        foreach(var c in shown) {
            var row=Table(columns);var proxy=Flag(c["proxy"]);var rate=Num(c["rate"]);
            Put(row,Dot(proxy),0);
            Put(row,Text(Str(c["host"])),1,0);
            if(!narrow) {
                Put(row,Text(Str(c["process"]),12,Look.Secondary,mono:true),2);
                Put(row,Text(Str(c["rule"]),12,Look.Secondary,mono:true),3);
            }
            Put(row,Text(Exit(c),13,proxy?Look.Text:Look.Secondary),4);
            var speed=Text(Rate(rate),12,rate>0?Look.Text:Dim,mono:true,align:TextAlignment.Right);
            if(!narrow && samples.TryGetValue(Str(c["id"]),out var history)) {
                var cell=new DockPanel();
                cell.Children.Add(new RateTrace(history.ToArray()) {Width=36,Height=18});
                cell.Children.Add(speed);
                Put(row,cell,5);
            } else Put(row,speed,5);
            var line=Line_(row,36,Row);line.Background=Str(c["id"])==whyId&&whyId.Length>0?Look.Surface:Brushes.Transparent;
            var item=c;
            line.MouseLeftButtonUp+=(_,_)=>{var id=Str(item["id"]);if(whyId!=id) wholeSite=true;whyId=whyId==id?"":id;whyRow=whyId.Length>0?item:null;Fill();};
            line.ContextMenu=RowMenu(item);
            list.Children.Add(line);
        }
        if(shown.Count==0) list.Children.Add(new TextBlock {Text=L10n.Text("activity_nothing"),FontSize=13,Foreground=Look.Secondary,Margin=new Thickness(0,16,0,0)});
        var dock=new DockPanel();
        var top=Line_(header,30,Line);DockPanel.SetDock(top,Dock.Top);dock.Children.Add(top);
        dock.Children.Add(Scroll(list));
        if(!narrow) {dock.Margin=new Thickness(0,10,0,0);return dock;}
        var split=Table(Star(1),Px(264));split.Margin=new Thickness(0,10,0,0);
        Put(split,dock,0,0);
        var panel=WhyPanel(whyRow!);panel.Margin=new Thickness(14,0,0,0);Grid.SetColumn(panel,1);split.Children.Add(panel);
        return split;
    }

    // ---- The row's right-click menu and the "why" panel ----
    private ContextMenu RowMenu(JsonNode c) {
        var host=Str(c["host"]);var id=Str(c["id"]);
        var menu=new ContextMenu();
        menu.Opened+=(_,_)=>menuOpen=true;
        menu.Closed+=(_,_)=>{menuOpen=false;Fill();};
        MenuItem Item(string header,Action? click,string gesture="") {
            var item=new MenuItem {Header=header,InputGestureText=gesture};
            if(click is not null) item.Click+=(_,_)=>click();
            return item;
        }
        menu.Items.Add(new MenuItem {Header=new TextBlock {Text=host,FontSize=12,Foreground=Look.Secondary,TextTrimming=TextTrimming.CharacterEllipsis,TextWrapping=TextWrapping.NoWrap,MaxWidth=280},IsEnabled=false});
        if(host.Length>0&&AddRule is not null) {
            foreach(var (key,policy) in new[]{("menu_always_proxy","proxy"),("menu_always_direct","direct"),("menu_block","block")}) {
                var site=Advanced.Site(host);
                if(site!=host) {
                    var sub=Item(L10n.Text(key),null);
                    sub.Items.Add(Item(L10n.Text("menu_whole_site",site),()=>Rule(site,true,policy)));
                    sub.Items.Add(Item(L10n.Text("menu_only_domain",host),()=>Rule(host,false,policy)));
                    menu.Items.Add(sub);
                } else menu.Items.Add(Item(L10n.Text(key),()=>Rule(host,true,policy)));
            }
            menu.Items.Add(new Separator());
        }
        var copy=Item(L10n.Text("menu_copy_domain"),()=>{try {Clipboard.SetText(host);Show(L10n.Text("menu_copied"),null);} catch {/* clipboard busy */}});
        copy.IsEnabled=host.Length>0;menu.Items.Add(copy);
        if(id.Length>0&&CloseConnection is not null) menu.Items.Add(Item(L10n.Text("menu_close_connection"),()=>CloseConnection(id)));
        menu.Items.Add(Item(L10n.Text("menu_why"),()=>{whyId=id;whyRow=c;wholeSite=true;}));
        return menu;
    }
    /// A rule change asks first in the note at the bottom (one slip in a list that moves would otherwise reroute a site).
    private void Rule(string name,bool site,string policy) {
        if(AddRule is null) return;
        var box=new StackPanel {MaxWidth=480};
        var key=policy switch {"direct"=>"menu_always_direct","block"=>"menu_block",_=>"menu_always_proxy"};
        box.Children.Add(new TextBlock {Text=L10n.Text("rule_confirm",name,L10n.Text(key)),FontSize=14,FontWeight=FontWeights.SemiBold,TextWrapping=TextWrapping.Wrap});
        box.Children.Add(new TextBlock {Text=L10n.Text(site?"rule_confirm_site":"rule_confirm_domain"),FontSize=12,Foreground=Look.Secondary,TextWrapping=TextWrapping.Wrap,Margin=new Thickness(0,4,0,12)});
        var buttons=new StackPanel {Orientation=Orientation.Horizontal,HorizontalAlignment=HorizontalAlignment.Right};
        var cancel=new Button {Content=Text(L10n.Text("cancel"),13),Height=30,Padding=new Thickness(14,0,14,0),Background=Look.Selected,Margin=new Thickness(0,0,8,0)};
        cancel.Click+=(_,_)=>{toastTimer.Stop();toast.Visibility=Visibility.Collapsed;};
        var ok=new Button {Content=new TextBlock {Text=L10n.Text("rule_confirm_ok"),FontSize=13,FontWeight=FontWeights.SemiBold,Foreground=Look.OnAccent},Height=30,Padding=new Thickness(14,0,14,0),Background=Look.Accent};
        ok.Click+=(_,_)=>{toast.Visibility=Visibility.Collapsed;ApplyRule(name,site,policy);};
        buttons.Children.Add(cancel);buttons.Children.Add(ok);box.Children.Add(buttons);
        toastTimer.Stop();toast.Child=box;toast.Visibility=Visibility.Visible;
        ok.Focus();
    }
    private async void ApplyRule(string name,bool site,string policy) {
        if(AddRule is null) return;
        var before=Advanced.SetQuickRule(name,site,policy);
        var live=await AddRule(name,site,policy);
        Show(L10n.Text(live?"rule_added":"rule_added_later",name,L10n.Text(policy switch {"direct"=>"policy_direct","block"=>"policy_block",_=>"policy_proxy"})),before);
    }
    private void Show(string text,string? before) {
        var line=new StackPanel {Orientation=Orientation.Horizontal};
        line.Children.Add(new TextBlock {Text=text,FontSize=13,VerticalAlignment=VerticalAlignment.Center,MaxWidth=460,TextWrapping=TextWrapping.Wrap});
        if(before is not null) {
            var undo=new Button {Content=new TextBlock {Text=L10n.Text("rule_undo"),FontSize=13,FontWeight=FontWeights.SemiBold,Foreground=Look.Accent},Padding=new Thickness(8,0,8,0),Height=26,Margin=new Thickness(10,0,-8,0)};
            undo.Click+=async(_,_)=>{Advanced.RulesText=before;Show(L10n.Text("rule_undone"),null);if(RulesRestored is not null) await RulesRestored();};
            line.Children.Add(undo);
        }
        toast.Child=line;toast.Visibility=Visibility.Visible;toastTimer.Stop();toastTimer.Start();
    }
    /// Which rule sent the connection where it went: a short name for the path, and one sentence.
    private static (string Chip,string Line) Reason(JsonNode c) {
        var rule=Str(c["rule"]);var proxy=Flag(c["proxy"]);
        if(Flag(c["mine"])) return (L10n.Text("why_mine"),L10n.Text("why_mine_line",rule));
        return rule switch {
            "RULE-SET,ai"=>(L10n.Text("why_ai"),L10n.Text("why_ai_line")),
            "RULE-SET,cn_domain" or "RULE-SET,cn_ip"=>(L10n.Text("why_cn"),L10n.Text("why_cn_line")),
            "RULE-SET,private_domain"=>(L10n.Text("why_local"),L10n.Text("why_local_line")),
            "MATCH"=>(L10n.Text("why_rest"),L10n.Text(proxy?"why_rest_proxy":"why_rest_direct")),
            _ when rule.StartsWith("IP-CIDR,",StringComparison.Ordinal)=>(L10n.Text("why_local"),L10n.Text("why_local_line")),
            _ when rule.StartsWith("PROCESS-NAME,",StringComparison.Ordinal)=>(L10n.Text("why_app"),L10n.Text("why_app_line")),
            _=>(rule.Length==0?"—":rule,""),
        };
    }
    private static Border Chip(string text,bool lit=false,bool mono=false)=>new() {
        Background=lit?Look.Selected:Look.Hex("#28282E"),CornerRadius=new CornerRadius(6),Padding=new Thickness(10,0,10,0),Height=26,Margin=new Thickness(0,0,6,6),
        Child=Text(text,12,lit?Look.Text:Look.Secondary,mono)};
    private static TextBlock Arrow()=>new() {Text="→",FontSize=12,Foreground=Look.Faint,VerticalAlignment=VerticalAlignment.Center,Margin=new Thickness(0,0,6,6)};
    /// The connection's details, a column at the right of the list: why it went this way, then everything the
    /// menu offers (the rule for the whole site or only this name, copy, close, the rules page).
    private Border WhyPanel(JsonNode c) {
        var host=Str(c["host"]);var proxy=Flag(c["proxy"]);var via=Str(c["via"]);var id=Str(c["id"]);
        var (chip,sentence)=Reason(c);
        var stack=new StackPanel();
        var head=new DockPanel();
        var close=new Button {Content=Look.Icon("\uE711",10,Look.Secondary),Width=26,Height=26,Padding=new Thickness(0),HorizontalContentAlignment=HorizontalAlignment.Center,VerticalAlignment=VerticalAlignment.Top};
        AutomationProperties.SetName(close,L10n.Text("close"));
        close.Click+=(_,_)=>{whyId="";whyRow=null;Fill();};
        DockPanel.SetDock(close,Dock.Right);head.Children.Add(close);
        head.Children.Add(new TextBlock {Text=host,FontSize=14,FontWeight=FontWeights.SemiBold,TextWrapping=TextWrapping.Wrap,Margin=new Thickness(0,3,8,0)});
        stack.Children.Add(head);
        stack.Children.Add(new TextBlock {Text=L10n.Text("menu_why"),FontSize=12,Foreground=Look.Secondary,Margin=new Thickness(0,12,0,8)});
        var path=new WrapPanel();
        path.Children.Add(Chip(chip,true));path.Children.Add(Arrow());
        path.Children.Add(Chip(L10n.Text(proxy?"activity_proxy":"activity_direct")));
        if(proxy) {
            path.Children.Add(Arrow());path.Children.Add(Chip(Exit(c)));
            if(via.Length>0&&via!=Exit(c)) {path.Children.Add(Arrow());path.Children.Add(Chip(via,mono:true));}
        }
        stack.Children.Add(path);
        if(sentence.Length>0) stack.Children.Add(new TextBlock {Text=sentence,FontSize=12,Foreground=Look.Secondary,TextWrapping=TextWrapping.Wrap,Margin=new Thickness(0,2,0,0)});
        if(host.Length>0&&AddRule is not null) {
            var site=Advanced.Site(host);var whole=wholeSite||site==host;
            if(site!=host) {
                var scope=new StackPanel();
                foreach(var (index,label,on) in new[]{(0,L10n.Text("menu_whole_site",site),whole),(1,L10n.Text("menu_only_domain",host),!whole)}) {
                    var pick=new Button {Content=Text(label,12,on?Look.Text:Look.Secondary),Height=28,Padding=new Thickness(10,0,10,0),Background=on?Look.Selected:Brushes.Transparent,
                        HorizontalContentAlignment=HorizontalAlignment.Left,Margin=new Thickness(0,index==0?0:2,0,0)};
                    AutomationProperties.SetName(pick,label+(on?L10n.Text("current_page"):""));
                    pick.Click+=(_,_)=>{wholeSite=index==0;Fill();};
                    scope.Children.Add(pick);
                }
                stack.Children.Add(new Border {Background=Look.Hex("#28282E"),CornerRadius=new CornerRadius(8),Padding=new Thickness(2),Child=scope,Margin=new Thickness(0,14,0,0)});
            }
            var target=whole?site:host;
            foreach(var (key,policy) in new[]{("menu_always_proxy","proxy"),("menu_always_direct","direct"),("menu_block","block")}) {
                var button=new Button {Content=Text(L10n.Text(key),12,policy=="block"?Look.Danger:Look.Text),Height=30,Padding=new Thickness(8,0,8,0),Background=Look.Selected,
                    HorizontalContentAlignment=HorizontalAlignment.Center,Margin=new Thickness(0,policy=="proxy"?(site!=host?8:14):6,0,0)};
                button.Click+=(_,_)=>Rule(target,whole,policy);
                stack.Children.Add(button);
            }
        }
        Button Link(string key,Action click) {
            var link=new Button {Content=Text(L10n.Text(key),12,Look.Secondary),Height=26,Padding=new Thickness(0),HorizontalAlignment=HorizontalAlignment.Left,HorizontalContentAlignment=HorizontalAlignment.Left,Margin=new Thickness(0,4,0,0),Background=Brushes.Transparent};
            link.Click+=(_,_)=>click();
            return link;
        }
        var links=new StackPanel {Margin=new Thickness(0,12,0,0)};
        if(host.Length>0) links.Children.Add(Link("menu_copy_domain",()=>{try {Clipboard.SetText(host);Show(L10n.Text("menu_copied"),null);} catch {/* clipboard busy */}}));
        if(id.Length>0&&CloseConnection is not null) links.Children.Add(Link("menu_close_connection",()=>CloseConnection(id)));
        if(OpenRules is not null) links.Children.Add(Link("why_open_rules",()=>OpenRules()));
        stack.Children.Add(links);
        return new Border {Background=Card,CornerRadius=new CornerRadius(10),Padding=new Thickness(16,14,10,14),
            Child=new ScrollViewer {Content=stack,VerticalScrollBarVisibility=ScrollBarVisibility.Auto,Focusable=false}};
    }

    private (long Proxy,long Direct) Split()=>(Num(data?["proxy"]),Num(data?["direct"]));
    private static Border CardOf(UIElement child,Thickness? margin=null)=>new() {Background=Card,CornerRadius=new CornerRadius(10),Padding=new Thickness(18,16,18,16),Child=child,Margin=margin??new Thickness(0)};
    private static FrameworkElement Legend(bool proxy,long bytes,bool free=false) {
        var line=new TextBlock {FontSize=12,Foreground=proxy?Look.Text:Look.Secondary,VerticalAlignment=VerticalAlignment.Center,TextWrapping=TextWrapping.NoWrap};
        line.Inlines.Add(new Run("■ ") {Foreground=proxy?Look.Accent:Direct});
        line.Inlines.Add(new Run(L10n.Text(proxy?"activity_proxy":"activity_direct")+" "));
        line.Inlines.Add(new Run(Size(bytes)) {FontFamily=Mono,Foreground=Look.Text});
        if(free) line.Inlines.Add(new Run(" · "+L10n.Text("activity_direct_free")));
        return line;
    }

    private FrameworkElement Ranking() {
        var (proxy,direct)=Split();
        var total=Size(proxy+direct).Split(' ',2);
        var figure=new StackPanel {Margin=new Thickness(0,0,24,0),VerticalAlignment=VerticalAlignment.Center};
        figure.Children.Add(Text(L10n.Text("activity_this_session"),12,Look.Secondary));
        var number=new TextBlock {Margin=new Thickness(0,4,0,0)};
        number.Inlines.Add(new Run(total[0]) {FontFamily=Look.Dots,FontSize=32});
        if(total.Length>1) number.Inlines.Add(new Run(" "+total[1]) {FontFamily=Mono,FontSize=12,Foreground=Look.Secondary});
        figure.Children.Add(number);
        var bar=new Grid {Height=8};
        bar.ColumnDefinitions.Add(new ColumnDefinition {Width=Star(Math.Max(proxy,1))});bar.ColumnDefinitions.Add(new ColumnDefinition {Width=Star(Math.Max(direct,proxy+direct==0?1:0))});
        bar.Children.Add(new Rectangle {Fill=proxy+direct==0?Look.Raised:Look.Accent,Margin=new Thickness(0,0,direct>0?3:0,0)});
        var directBar=new Rectangle {Fill=Direct};Grid.SetColumn(directBar,1);bar.Children.Add(directBar);
        var legend=new DockPanel {Margin=new Thickness(0,8,0,0)};
        var right=Legend(false,direct,true);DockPanel.SetDock(right,Dock.Right);legend.Children.Add(right);legend.Children.Add(Legend(true,proxy));
        var split=new StackPanel {VerticalAlignment=VerticalAlignment.Center};split.Children.Add(bar);split.Children.Add(legend);
        var summary=Table(GridLength.Auto,Star(1));Put(summary,figure,0);Put(summary,split,1,0);

        var cards=Table(Star(1),Star(1));cards.Margin=new Thickness(0,14,0,0);
        var byDomain=RankList(L10n.Text("activity_by_domain"),data?["domains"] as JsonArray,false,null);
        var apps=data?["apps"] as JsonArray;
        // Process names exist on Windows (find-process); without them the second list ranks by rule.
        var byApp=apps is { Count: >0 }?RankList(L10n.Text("activity_by_app"),apps,true,null):RankList(L10n.Text("activity_by_rule"),data?["rules"] as JsonArray,true,null);
        Put(cards,byDomain,0,0);byApp.Margin=new Thickness(14,0,0,0);Grid.SetColumn(byApp,1);cards.Children.Add(byApp);
        var stack=new StackPanel {Margin=new Thickness(0,14,0,0)};stack.Children.Add(CardOf(summary));stack.Children.Add(cards);
        return Scroll(stack);
    }
    private Border RankList(string title,JsonArray? rows,bool mono,string? note) {
        var stack=new StackPanel();
        stack.Children.Add(Text(title,12,Look.Secondary));
        var list=rows?.Where(r=>r is not null).Select(r=>r!).ToList()??new();
        var top=list.Count>0?Math.Max(1,Num(list[0]["bytes"])):1;
        foreach(var row in list) {
            var name=new StackPanel {VerticalAlignment=VerticalAlignment.Center};
            name.Children.Add(Text(Str(row["name"]),mono?12.5:13,mono:mono));
            name.Children.Add(new DotBar((double)Num(row["bytes"])/top,Flag(row["proxy"])?Look.Accent:Direct) {Height=4,Margin=new Thickness(0,6,0,0)});
            var line=Table(Star(1),Px(78));line.Margin=new Thickness(0,7,0,7);
            Put(line,name,0);Put(line,Text(Size(Num(row["bytes"])),12,mono:true,align:TextAlignment.Right),1);
            stack.Children.Add(line);
        }
        if(list.Count==0) stack.Children.Add(new TextBlock {Text=L10n.Text("activity_nothing"),FontSize=12,Foreground=Look.Secondary,Margin=new Thickness(0,10,0,0)});
        if(note is not null) stack.Children.Add(new TextBlock {Text=note,FontSize=11,Foreground=Look.Faint,TextWrapping=TextWrapping.Wrap,Margin=new Thickness(0,10,0,0)});
        return CardOf(stack);
    }

    private FrameworkElement Hours() {
        var (proxy,direct)=Split();
        var hours=(data?["hours"] as JsonArray)?.Select(h=>(Proxy:Num(h?[0]),Direct:Num(h?[1]))).ToList()??new();
        while(hours.Count<24) hours.Add((0,0));
        var peak=Enumerable.Range(0,24).OrderByDescending(i=>hours[i].Proxy+hours[i].Direct).First();
        var head=new DockPanel();
        if(hours[peak].Proxy+hours[peak].Direct>0) {var max=Text(L10n.Text("activity_peak",peak,Size(hours[peak].Proxy+hours[peak].Direct)),12,Look.Secondary,mono:true);DockPanel.SetDock(max,Dock.Right);head.Children.Add(max);}
        var left=new StackPanel {Orientation=Orientation.Horizontal};
        left.Children.Add(Text(L10n.Text("activity_per_hour"),12,Look.Secondary));
        var p=Legend(true,proxy);p.Margin=new Thickness(18,0,0,0);left.Children.Add(p);
        var d=Legend(false,direct);d.Margin=new Thickness(14,0,0,0);left.Children.Add(d);
        head.Children.Add(left);
        var axis=new Grid {Margin=new Thickness(0,8,0,0)};
        for(var i=0;i<5;i++) axis.ColumnDefinitions.Add(new ColumnDefinition {Width=Star(1)});
        string[] ticks={"0","6","12","18","24"};
        for(var i=0;i<5;i++) Put(axis,Text(ticks[i],11,Look.Faint,mono:true,align:i==0?TextAlignment.Left:i==4?TextAlignment.Right:TextAlignment.Center),i,0);
        var chart=new HourBars(hours,DateTime.Now.Hour) {Margin=new Thickness(0,14,0,0)};
        var dock=new DockPanel();
        DockPanel.SetDock(head,Dock.Top);dock.Children.Add(head);
        DockPanel.SetDock(axis,Dock.Bottom);dock.Children.Add(axis);
        dock.Children.Add(chart);
        var card=CardOf(dock);card.Margin=new Thickness(0,14,0,14);card.Height=248;
        var stack=new StackPanel();
        stack.Children.Add(card);
        stack.Children.Add(RankList(L10n.Text("activity_by_domain"),data?["domains"] as JsonArray,false,null));
        return Scroll(stack);
    }

    private FrameworkElement Lookups() {
        var rows=(data?["dns"] as JsonArray)?.Where(r=>r is not null).Select(r=>r!).ToList()??new();
        GridLength[] columns={Px(72),Star(1),Px(150),Px(70)};
        var header=Table(columns);
        var labels=new[]{"activity_time","activity_domain","activity_result","activity_route"};
        for(var i=0;i<labels.Length;i++) Put(header,Text(L10n.Text(labels[i]),11,Look.Faint),i,i==0?0:12);
        var list=new StackPanel();
        foreach(var r in rows) {
            var proxy=Flag(r["proxy"]);
            var row=Table(columns);
            Put(row,Text(DateTimeOffset.FromUnixTimeMilliseconds(Num(r["time"])).ToLocalTime().ToString("HH:mm:ss",L10n.Culture),12,Look.Secondary,mono:true),0,0);
            Put(row,Text(Str(r["host"])),1);
            var result=Str(r["result"]);
            Put(row,proxy?Text(L10n.Text("activity_resolved_by_node"),12,Look.Secondary):Text(result.Length>0?result:"—",12,Look.Text,mono:true),2);
            var route=new StackPanel {Orientation=Orientation.Horizontal};route.Children.Add(Dot(proxy));
            route.Children.Add(new TextBlock {Text=L10n.Text(proxy?"activity_proxy":"activity_direct"),FontSize=12,Margin=new Thickness(6,0,0,0),VerticalAlignment=VerticalAlignment.Center});
            Put(row,route,3);
            list.Children.Add(Line_(row,36,Row));
        }
        if(rows.Count==0) list.Children.Add(new TextBlock {Text=L10n.Text("activity_nothing"),FontSize=13,Foreground=Look.Secondary,Margin=new Thickness(0,16,0,0)});
        var note=new TextBlock {Text=L10n.Text("activity_dns_note"),FontSize=11,Foreground=Look.Faint,TextWrapping=TextWrapping.Wrap,Margin=new Thickness(0,12,0,0)};
        var dock=new DockPanel {Margin=new Thickness(0,14,0,0)};
        var top=Line_(header,30,Line);DockPanel.SetDock(top,Dock.Top);dock.Children.Add(top);
        DockPanel.SetDock(note,Dock.Bottom);dock.Children.Add(note);
        dock.Children.Add(Scroll(list));
        return dock;
    }
}

/// A track of square dots, the lit share in color: the rankings' bars.
public sealed class DotBar(double share,Brush color):FrameworkElement {
    private static readonly Brush Track=Look.Hex("#343439");
    protected override void OnRender(DrawingContext dc) {
        var count=(int)((ActualWidth+2)/6);var lit=share<=0?0:Math.Max(1,(int)Math.Round(count*Math.Min(1,share)));
        for(var i=0;i<count;i++) dc.DrawRectangle(i<lit?color:Track,null,new Rect(i*6,0,4,ActualHeight));
    }
}

/// 24 columns of square dots, proxied (amber) stacked on direct (dark green); the current hour is outlined.
public sealed class HourBars(IReadOnlyList<(long Proxy,long Direct)> hours,int now):FrameworkElement {
    private static readonly Brush Direct=Look.Hex("#9999A4"),Empty=Look.Hex("#29292D");
    private static readonly Pen Now=new(Look.Hex("#80DEDEE3"),1) {DashStyle=DashStyles.Dash};
    protected override void OnRender(DrawingContext dc) {
        double pitch=6,block=4,width=12,step=(ActualWidth-width)/23;
        var rows=Math.Max(1,(int)((ActualHeight+pitch-block)/pitch));
        var max=Math.Max(1,hours.Max(h=>h.Proxy+h.Direct));
        for(var i=0;i<24;i++) {
            var left=Math.Round(i*step);var (p,d)=hours[i];
            if(p+d==0) {dc.DrawRectangle(Empty,null,new Rect(left,ActualHeight-block,width,block));continue;}
            var dRows=d<=0?0:Math.Max(1,(int)Math.Round((double)rows*d/max));
            var pRows=p<=0?0:Math.Max(1,Math.Min(rows-dRows,(int)Math.Round((double)rows*p/max)));
            for(var r=0;r<dRows;r++) dc.DrawRectangle(Direct,null,new Rect(left,ActualHeight-block-r*pitch,width,block));
            for(var r=0;r<pRows;r++) dc.DrawRectangle(Look.Accent,null,new Rect(left,ActualHeight-block-(dRows+r)*pitch,width,block));
            if(i==now) dc.DrawRectangle(null,Now,new Rect(left-3.5,ActualHeight-(dRows+pRows)*pitch-3.5,width+7,(dRows+pRows)*pitch+5));
        }
    }
}

internal sealed class RateTrace(long[] samples):FrameworkElement {
    protected override void OnRender(DrawingContext dc) {
        var peak=(double)Math.Max(1,samples.Max());
        var step=ActualWidth/15;
        for(var i=0;i<15;i++) {
            var index=i+samples.Length-15;
            var value=index<0?0:samples[index];
            var height=Math.Max(1,ActualHeight*Math.Sqrt(value/peak));
            dc.DrawRectangle(value>0?Look.Accent:Look.Hairline,null,new Rect(i*step,(ActualHeight-height)/2,step*0.65,height));
        }
    }
}
